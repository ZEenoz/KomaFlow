/**
 * Remote GPU OCR adapter.
 *
 * The engine uploads the page once (or reuses a session-cached `imageId`) and maps the gateway's
 * raw, unmerged line list onto {@link OcrResult}. All cleaning, SFX classification, balloon
 * ownership, and merging stay in `OcrManager`, so remote OCR behaves exactly like local OCR from
 * the rest of the pipeline's point of view.
 */

import type { Point2D } from '../../../shared/utils/geometry';
import {
  RemoteServerClient,
  RemoteServerError,
} from '../../services/RemoteServerClient';
import type {
  RemoteEndpointConfig,
  RemoteOcrLine,
  RemoteOcrRequest,
  RemoteOcrResult,
  RemotePoint,
} from '../../services/RemoteServerClient';
import type { RemotePageSession } from '../../services/RemotePageSession';
import { encodeRemoteUploadBlob } from '../../utils/remoteImageEncoding';
import type { IOcrEngine, OcrBox, OcrResult } from './BaseOcrEngine';

/** Error code used when a page cannot be decoded for upload. */
const INVALID_IMAGE_CODE = 'INVALID_IMAGE';

/** Error code used when the server returns a malformed OCR line. */
const INVALID_RESPONSE_CODE = 'INVALID_RESPONSE';

/**
 * Remote GPU implementation of {@link IOcrEngine}.
 *
 * The engine owns no model state; `init` and `destroy` only exist to satisfy the interface.
 */
export class RemoteOcrEngine implements IOcrEngine {
  /** Endpoint of the remote OCR model. */
  private readonly config: RemoteEndpointConfig;

  /** Optional per-job page cache shared with the other remote vision stages. */
  private readonly session?: RemotePageSession;

  /** Transport used for every OCR request. */
  private readonly client: RemoteServerClient;

  /**
   * Creates a remote OCR adapter.
   *
   * @param config - Endpoint carrying the server URL, API key, and OCR model ID.
   * @param session - Optional per-job page session for cached-page reuse.
   * @param client - Optional transport override; defaults to a real {@link RemoteServerClient}.
   */
  constructor(
    config: RemoteEndpointConfig,
    session?: RemotePageSession,
    client?: RemoteServerClient,
  ) {
    this.config = config;
    this.session = session;
    this.client = client ?? new RemoteServerClient();
  }

  /**
   * Initializes the adapter.
   *
   * Remote inference needs no local resources, so this resolves immediately.
   *
   * @returns A promise that resolves when initialization is complete.
   */
  async init(): Promise<void> {
    // Remote inference runs on the gateway; no local model state to prepare.
  }

  /**
   * Recognizes text lines through the gateway.
   *
   * The first call uploads the page as multipart/form-data with
   * `cacheImage: session.shouldCacheImage(serverId)`. Later calls on the same server reuse the
   * cached `imageId` returned by the server, re-uploading once when the gateway reports the page
   * expired. A returned `imageId` is recorded on the session so bubble and inpaint stages can skip
   * their own uploads.
   *
   * @param imageBuffer - Raw source image bytes.
   * @param sourceLang - Optional source-language hint forwarded to the OCR model.
   * @returns Mapped OCR lines ready for `OcrManager`'s existing post-processing.
   * @throws `RemoteServerError` on transport, HTTP, protocol, or payload failure.
   */
  async recognize(imageBuffer: ArrayBuffer, sourceLang?: string): Promise<OcrResult> {
    const hint = sourceLang?.trim() || undefined;
    const imageId = this.session?.getImageId(this.config.serverId);
    const result =
      imageId && this.session
        ? await this.session.withCachedImageRetry(this.config.serverId, (activeImageId) =>
            this.client.runOcr(
              this.config,
              withSourceLang({ imageId: activeImageId }, hint),
            ),
          )
        : await this.client.runOcr(
            this.config,
            withSourceLang(await this.buildUploadRequest(imageBuffer), hint),
          );
    this.rememberImageId(result);
    return mapOcrResult(result, this.config.serverName);
  }

  /**
   * Releases adapter resources.
   *
   * The remote engine holds no local sessions, so this is a no-op.
   *
   * @returns A promise that resolves when destruction is complete.
   */
  async destroy(): Promise<void> {
    // No local inference session or GPU buffer is owned by this adapter.
  }

  /**
   * Reports whether a local execution provider matches the current hardware.
   *
   * Remote inference has no local provider, so the adapter is always considered current.
   *
   * @returns Always true.
   */
  async isProviderCurrent(): Promise<boolean> {
    return true;
  }

  /**
   * Builds the upload-mode OCR request used when no cached page exists.
   *
   * @param imageBuffer - Raw source image bytes used for the upload.
   * @returns The request payload accepted by {@link RemoteServerClient.runOcr}.
   * @throws `RemoteServerError` when the page cannot be encoded for upload.
   */
  private async buildUploadRequest(imageBuffer: ArrayBuffer): Promise<RemoteOcrRequest> {
    return {
      image: await this.resolvePageBlob(imageBuffer),
      cacheImage: this.session?.shouldCacheImage(this.config.serverId) ?? false,
    };
  }

  /**
   * Resolves the encoded page bytes for an upload-mode request.
   *
   * @param imageBuffer - Raw source image bytes.
   * @returns The compressed page blob.
   * @throws `RemoteServerError` when bitmap decoding or encoding fails.
   */
  private async resolvePageBlob(imageBuffer: ArrayBuffer): Promise<Blob> {
    if (this.session) return this.session.getUploadBlob(this.config.serverId);

    const source = new Blob([imageBuffer]);
    if (typeof createImageBitmap !== 'function') {
      throw new RemoteServerError(
        `${this.config.serverName} OCR upload cannot decode images in this runtime.`,
        { code: INVALID_IMAGE_CODE, serverName: this.config.serverName },
      );
    }

    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(source);
    } catch (error) {
      throw new RemoteServerError(
        `${this.config.serverName} OCR upload could not decode the page image.`,
        { code: INVALID_IMAGE_CODE, serverName: this.config.serverName, cause: error },
      );
    }

    try {
      return await encodeRemoteUploadBlob(source, bitmap.width, bitmap.height, {
        serverName: this.config.serverName,
      });
    } finally {
      bitmap.close();
    }
  }

  /**
   * Stores a server-returned cache key on the shared page session.
   *
   * @param result - OCR response that may carry an `imageId`.
   */
  private rememberImageId(result: RemoteOcrResult): void {
    if (result.imageId) {
      this.session?.setImageId(this.config.serverId, result.imageId);
    }
  }
}

/**
 * Attaches an optional source-language hint without adding an undefined property.
 *
 * @param request - Base OCR request.
 * @param sourceLang - Trimmed source-language hint, or undefined when the page is language-agnostic.
 * @returns The request itself, or a copy carrying `sourceLang`.
 */
function withSourceLang(
  request: RemoteOcrRequest,
  sourceLang: string | undefined,
): RemoteOcrRequest {
  return sourceLang ? { ...request, sourceLang } : request;
}

/**
 * Maps raw gateway lines onto the aligned {@link OcrResult} arrays.
 *
 * Detection confidence falls back to recognition confidence when a gateway omits
 * `detectionScore`, keeping every optional array aligned by index.
 *
 * @param result - Raw OCR response.
 * @param serverName - Server nickname used in malformed-payload errors.
 * @returns Aligned texts, boxes, scores, detection scores, and polygons.
 * @throws `RemoteServerError` when a line has no usable polygon.
 */
function mapOcrResult(result: RemoteOcrResult, serverName: string): OcrResult {
  const texts: string[] = [];
  const boxes: OcrBox[] = [];
  const scores: number[] = [];
  const detectionScores: number[] = [];
  const polygons: Point2D[][] = [];

  for (const line of result.lines) {
    const polygon = copyPolygon(line.polygon, serverName);
    texts.push(line.text);
    boxes.push(boxFromPolygon(polygon));
    scores.push(line.score);
    detectionScores.push(resolveDetectionScore(line));
    polygons.push(polygon);
  }

  return { texts, boxes, scores, detectionScores, polygons };
}

/**
 * Copies a remote polygon into the pipeline's point shape.
 *
 * @param polygon - Server polygon in source-image pixels.
 * @param serverName - Server nickname used in malformed-payload errors.
 * @returns A mutable polygon copy.
 * @throws `RemoteServerError` when the polygon is empty, or when any coordinate is not a
 *   finite number.
 */
function copyPolygon(polygon: readonly RemotePoint[] | undefined, serverName: string): Point2D[] {
  if (!polygon || polygon.length === 0) {
    throw new RemoteServerError(
      `${serverName} returned an OCR line without a polygon.`,
      { code: INVALID_RESPONSE_CODE, serverName },
    );
  }
  return polygon.map((point) => {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      throw new RemoteServerError(
        `${serverName} returned an OCR polygon with non-finite coordinates.`,
        { code: INVALID_RESPONSE_CODE, serverName },
      );
    }
    return { x: point.x, y: point.y };
  });
}

/**
 * Computes the axis-aligned box around an oriented text quadrilateral.
 *
 * @param polygon - Polygon in source-image pixels.
 * @returns Rounded, non-degenerate bounds matching local OCR box construction.
 */
function boxFromPolygon(polygon: Point2D[]): OcrBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const point of polygon) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }

  return {
    x: Math.max(0, Math.round(minX)),
    y: Math.max(0, Math.round(minY)),
    w: Math.max(1, Math.round(maxX - minX)),
    h: Math.max(1, Math.round(maxY - minY)),
  };
}

/**
 * Reads one line's detection confidence with a recognition-score fallback.
 *
 * @param line - Raw server line.
 * @returns The detection confidence, or the recognition score when omitted.
 */
function resolveDetectionScore(line: RemoteOcrLine): number {
  return line.detectionScore ?? line.score;
}
