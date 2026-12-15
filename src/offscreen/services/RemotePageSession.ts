/**
 * Per-job coordinator for progressive Remote GPU page uploads.
 *
 * One session lives for a single `runPipeline` execution. It encodes the page at most once, shares
 * that blob across remote stages, and reuses a server-side `imageId` only when the server advertises
 * page caching and at least two vision stages target it. Stateless gateways therefore never receive
 * `cacheImage: true` and never receive a `DELETE /api/v1/pages` call.
 */

import { parseRemoteEngineId } from '../../shared/remoteServer';
import {
  RemoteServerClient,
  RemoteServerError,
  isRemoteServerError,
} from './RemoteServerClient';
import type {
  RemoteEndpointConfig,
  RemotePageUploadResult,
} from './RemoteServerClient';
import {
  assertRemoteImageWithinLimits,
  encodeRemoteUploadBlob,
} from '../utils/remoteImageEncoding';
import type { RemoteVisionStage } from './RemoteStageError';

export type { RemoteVisionStage };

/** Server error code raised when a cached page has expired. */
const IMAGE_EXPIRED_CODE = 'IMAGE_EXPIRED';

/** Number of vision stages that must share a server before caching pays for itself. */
const MIN_SHARED_VISION_STAGES = 2;

/** Transport surface the session needs from {@link RemoteServerClient}. */
export interface RemotePageSessionTransport {
  /**
   * Uploads one encoded page to a server.
   *
   * @param config - Endpoint whose server receives the upload.
   * @param image - Encoded page bytes.
   * @returns Cache metadata including the new `imageId`.
   */
  uploadPage(config: RemoteEndpointConfig, image: Blob): Promise<RemotePageUploadResult>;

  /**
   * Evicts one cached page.
   *
   * @param config - Endpoint whose server owns the page.
   * @param imageId - Cache key to evict.
   * @returns Nothing; callers treat failures as best effort during cleanup.
   */
  deletePage(config: RemoteEndpointConfig, imageId: string): Promise<void>;
}

/**
 * Encodes the source page into the upload blob.
 *
 * @param image - Raw source image bytes.
 * @param width - Source width in pixels.
 * @param height - Source height in pixels.
 * @returns Encoded page blob.
 */
export type RemotePageImageEncoder = (
  image: ArrayBuffer,
  width: number,
  height: number,
) => Promise<Blob>;

/** Construction options for one pipeline's page session. */
export interface RemotePageSessionOptions {
  /** Resolved endpoint for every remote vision stage; duplicates per server are collapsed. */
  endpoints: readonly RemoteEndpointConfig[];
  /** OCR, bubble, and inpaint engine IDs active for this job; local IDs are ignored. */
  visionEngineIds: Readonly<Partial<Record<RemoteVisionStage, string | null>>>;
  /** Raw source image bytes encoded lazily on the first upload. */
  image: ArrayBuffer;
  /** Source width in pixels. */
  width: number;
  /** Source height in pixels. */
  height: number;
  /** Transport override used by managers and tests; defaults to a real client. */
  client?: RemotePageSessionTransport;
  /** Encoder override used by tests; defaults to {@link encodeRemoteUploadBlob}. */
  encodeImage?: RemotePageImageEncoder;
}

/**
 * Coordinates the encoded page blob and cached `imageId`s for one pipeline execution.
 *
 * The session never imports `PopupState`; managers pass only resolved endpoints and stage IDs.
 */
export class RemotePageSession {
  /** Source bytes encoded at most once per page. */
  private readonly image: ArrayBuffer;

  /** Source width in pixels. */
  private readonly width: number;

  /** Source height in pixels. */
  private readonly height: number;

  /** Active engine ID per remote vision stage. */
  private readonly visionEngineIds: Readonly<
    Partial<Record<RemoteVisionStage, string | null>>
  >;

  /** First resolved endpoint per server ID. */
  private readonly endpoints: Map<string, RemoteEndpointConfig>;

  /** Upload/delete transport. */
  private readonly client: RemotePageSessionTransport;

  /** Lazy upload-blob encoder. */
  private readonly encodeImage: RemotePageImageEncoder;

  /** Cached page IDs keyed by server ID. */
  private readonly imageIds = new Map<string, string>();

  /** Shared encoding promise; `null` until first use or after a failed encode. */
  private encodedBlob: Promise<Blob> | null = null;

  /** True once `dispose` has run. */
  private disposed = false;

  /**
   * Creates one pipeline-scoped page session.
   *
   * @param options - Endpoints, active stage IDs, source image dimensions, and test overrides.
   */
  constructor(options: RemotePageSessionOptions) {
    this.image = options.image;
    this.width = options.width;
    this.height = options.height;
    this.visionEngineIds = options.visionEngineIds;
    this.endpoints = new Map(
      options.endpoints.map((endpoint) => [endpoint.serverId, endpoint]),
    );
    this.client = options.client ?? new RemoteServerClient();
    this.encodeImage = options.encodeImage ?? encodeRemoteUploadBlob;
  }

  /**
   * Reports whether one server can safely reuse a cached page for this job.
   *
   * Caching requires an explicit `supportsPageCache === true` advertisement and at least two active
   * vision stages pointing at the same server. A single-stage job has nothing to coalesce, so the
   * session stays stateless instead of paying for a cache write it would never read.
   *
   * @param serverId - Registered server ID to inspect.
   * @returns True when the server advertises caching and two or more vision stages share it.
   */
  shouldCacheImage(serverId: string): boolean {
    const endpoint = this.endpoints.get(serverId);
    if (endpoint?.supportsPageCache !== true) return false;
    return this.countVisionStages(serverId) >= MIN_SHARED_VISION_STAGES;
  }

  /**
   * Reads the cached page ID for one server.
   *
   * @param serverId - Registered server ID to inspect.
   * @returns The active cache key, or `undefined` when no page is cached.
   */
  getImageId(serverId: string): string | undefined {
    return this.imageIds.get(serverId);
  }

  /**
   * Records a page ID returned by an upload or inference call.
   *
   * IDs are ignored for servers that must stay stateless, so a stray `imageId` from a non-caching
   * server cannot lead to a later delete or cached-mode request.
   *
   * @param serverId - Server that returned the page ID.
   * @param imageId - Cache key to remember.
   */
  setImageId(serverId: string, imageId: string): void {
    if (!imageId || !this.shouldCacheImage(serverId)) return;
    this.imageIds.set(serverId, imageId);
  }

  /**
   * Returns the encoded page blob, encoding it lazily at most once.
   *
   * @param serverId - Optional server whose advertised image limits must be satisfied before encode.
   * @returns The shared upload blob.
   * @throws `RemoteServerError` with code `IMAGE_TOO_LARGE` when the page exceeds the server's
   * limits, or the encoder's error when encoding fails.
   */
  async getUploadBlob(serverId?: string): Promise<Blob> {
    if (serverId) {
      const endpoint = this.requireEndpoint(serverId);
      assertRemoteImageWithinLimits(
        this.width,
        this.height,
        endpoint.serverName,
        endpoint.maxImageMegapixels,
        endpoint.maxImageEdgePx,
      );
    }

    if (!this.encodedBlob) {
      const pending = this.encodeImage(this.image, this.width, this.height).catch((error) => {
        this.encodedBlob = null;
        throw error;
      });
      this.encodedBlob = pending;
    }
    return this.encodedBlob;
  }

  /**
   * Runs one cached-page stage, transparently re-uploading once after `404 IMAGE_EXPIRED`.
   *
   * The first attempt uses the active `imageId`; if the server evicted the page (for example after a
   * long mobile pause), the session clears it, uploads the page again, and retries exactly once. A
   * second expiry propagates so the caller can apply its fallback policy instead of looping uploads.
   *
   * @param serverId - Server whose cache the stage reads.
   * @param run - Stage callback that receives the current cache key.
   * @returns The stage result.
   * @throws `RemoteServerError` with code `IMAGE_NOT_CACHED` when the server cannot cache, or
   * the stage's own error after the single retry.
   */
  async withCachedImageRetry<T>(
    serverId: string,
    run: (imageId: string) => Promise<T>,
  ): Promise<T> {
    if (!this.shouldCacheImage(serverId)) {
      throw new RemoteServerError(
        `${this.requireEndpoint(serverId).serverName} page caching is not active for this job.`,
        { code: 'IMAGE_NOT_CACHED', serverName: this.requireEndpoint(serverId).serverName },
      );
    }

    const activeImageId = this.imageIds.get(serverId) ?? (await this.uploadAndCache(serverId));
    try {
      return await run(activeImageId);
    } catch (error) {
      if (!isImageExpired(error)) throw error;
    }

    this.imageIds.delete(serverId);
    const refreshedImageId = await this.uploadAndCache(serverId);
    return await run(refreshedImageId);
  }

  /**
   * Deletes every cached page this session owns, best effort.
   *
   * Delete failures are logged and swallowed because cleanup must never fail a completed page job.
   * Servers that were kept stateless receive no delete request, and repeated calls are no-ops.
   *
   * @returns A promise that resolves after every delete attempt settles.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const deletions: Promise<void>[] = [];
    for (const [serverId, imageId] of this.imageIds) {
      if (!this.shouldCacheImage(serverId)) continue;
      const endpoint = this.endpoints.get(serverId);
      if (!endpoint) continue;
      deletions.push(
        (async () => {
          try {
            await this.client.deletePage(endpoint, imageId);
          } catch (error) {
            console.warn(
              `[RemotePageSession] Failed to delete cached page ${imageId} on ${endpoint.serverName}:`,
              error,
            );
          }
        })(),
      );
    }
    this.imageIds.clear();
    await Promise.all(deletions);
  }

  /**
   * Counts active vision stages that target one server.
   *
   * @param serverId - Registered server ID to count.
   * @returns Number of remote OCR/bubble/inpaint stages pointing at the server.
   */
  private countVisionStages(serverId: string): number {
    let count = 0;
    for (const engineId of Object.values(this.visionEngineIds)) {
      if (!engineId) continue;
      if (parseRemoteEngineId(engineId)?.serverId === serverId) count += 1;
    }
    return count;
  }

  /**
   * Uploads the encoded page and records the returned cache key.
   *
   * @param serverId - Server that receives the page.
   * @returns The new cache key.
   * @throws {@link RemoteServerError} when the server does not accept cached pages or upload fails.
   */
  private async uploadAndCache(serverId: string): Promise<string> {
    const endpoint = this.requireEndpoint(serverId);
    const blob = await this.getUploadBlob(serverId);
    const uploaded = await this.client.uploadPage(endpoint, blob);
    this.imageIds.set(serverId, uploaded.imageId);
    return uploaded.imageId;
  }

  /**
   * Resolves the endpoint for one server or fails with an actionable error.
   *
   * @param serverId - Registered server ID.
   * @returns The endpoint config registered for that server.
   * @throws {@link RemoteServerError} with code `UNKNOWN_SERVER` when the job did not register it.
   */
  private requireEndpoint(serverId: string): RemoteEndpointConfig {
    const endpoint = this.endpoints.get(serverId);
    if (!endpoint) {
      throw new RemoteServerError(
        `Remote page session has no endpoint for server ${serverId}.`,
        { code: 'UNKNOWN_SERVER', serverName: serverId },
      );
    }
    return endpoint;
  }
}

/**
 * Checks whether an error is the gateway's explicit expired-page signal.
 *
 * @param error - Value thrown by a cached-page stage.
 * @returns True when the error is a {@link RemoteServerError} coded `IMAGE_EXPIRED`.
 */
function isImageExpired(error: unknown): boolean {
  return isRemoteServerError(error) && error.code === IMAGE_EXPIRED_CODE;
}
