/**
 * Typed HTTP client for the KomaFlow Remote GPU Gateway protocol v1.
 *
 * Every request carries the server's Bearer token, a per-endpoint timeout, and a structured
 * {@link RemoteServerError} failure so callers can distinguish expired cached pages, auth failures,
 * oversized images, and transport faults without inspecting raw responses.
 */

import { REMOTE_PROTOCOL_VERSION } from '../../shared/remoteServer';
import type { RemoteServerCapabilities } from '../../shared/remoteServer';

/** OCR inference timeout in milliseconds. */
const OCR_TIMEOUT_MS = 30_000;

/** Bubble inference timeout in milliseconds. */
const BUBBLE_TIMEOUT_MS = 20_000;

/** Inpaint inference timeout in milliseconds. */
const INPAINT_TIMEOUT_MS = 45_000;

/** Capability discovery timeout in milliseconds. */
const CAPABILITIES_TIMEOUT_MS = 10_000;

/** Page upload/deletion timeout in milliseconds. */
const PAGE_TIMEOUT_MS = 30_000;

/** Health probe timeout in milliseconds. */
const HEALTH_TIMEOUT_MS = 10_000;

/** Header identifying the protocol revision used on every request. */
const PROTOCOL_HEADER = 'X-KomaFlow-Protocol';

/** Base path shared by every gateway endpoint. */
const API_BASE_PATH = '/api/v1';

/** Server error code used when an uploaded image is too large. */
const IMAGE_TOO_LARGE_CODE = 'IMAGE_TOO_LARGE';

/** Server error code used when a requested model is not installed. */
const MODEL_NOT_FOUND_CODE = 'MODEL_NOT_FOUND';

/** Response field carrying a structured gateway error. */
const ERROR_FIELD = 'error';

/**
 * Error raised by Remote GPU transport, protocol, and upload-encoding code.
 *
 * The `code` is the gateway's stable machine-readable code when present, or a client-side code such
 * as `TIMEOUT`, `NETWORK_ERROR`, or `INVALID_RESPONSE`.
 */
export class RemoteServerError extends Error {
  /** Machine-readable failure code. */
  readonly code: string;

  /** Server nickname the failure belongs to. */
  readonly serverName: string;

  /** HTTP status of the failed response, or omitted for transport and client-side failures. */
  readonly httpStatus?: number;

  /**
   * Creates a structured remote server error.
   *
   * @param message - User-actionable failure description.
   * @param details - Failure code, owning server name, optional HTTP status, and underlying cause.
   */
  constructor(
    message: string,
    details: { code: string; serverName: string; httpStatus?: number; cause?: unknown },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'RemoteServerError';
    this.code = details.code;
    this.serverName = details.serverName;
    this.httpStatus = details.httpStatus;
  }
}

/**
 * Narrows an unknown thrown value to a {@link RemoteServerError}.
 *
 * @param error - Value caught from a remote call.
 * @returns True when the value is a remote server error.
 */
export function isRemoteServerError(error: unknown): error is RemoteServerError {
  return error instanceof RemoteServerError;
}

/** Server-scoped values shared by every endpoint on one registered gateway. */
export interface RemoteServerConnection {
  /** Server nickname used in errors and fallback notices. */
  serverName: string;
  /** Normalized origin without a trailing slash, for example `https://gpu.example.dev`. */
  baseUrl: string;
  /** Bearer token; empty for gateways that run without authentication. */
  apiKey: string;
}

/** Everything one remote vision stage needs to call its server. */
export interface RemoteEndpointConfig extends RemoteServerConnection {
  /** Stable registration ID, unique per server. */
  serverId: string;
  /** Model ID selected for this stage. */
  modelId: string;
  /** True when the server implements `/api/v1/pages` page caching. */
  supportsPageCache?: boolean;
  /** Server-advertised maximum image size in megapixels. */
  maxImageMegapixels?: number;
  /** Server-advertised maximum single image edge in pixels. */
  maxImageEdgePx?: number;
}

/** A 2D point in source-image pixel coordinates. */
export interface RemotePoint {
  /** Horizontal coordinate in pixels. */
  x: number;
  /** Vertical coordinate in pixels. */
  y: number;
}

/** One OCR line returned by the gateway before local cleaning and merging. */
export interface RemoteOcrLine {
  /** Recognized text. */
  text: string;
  /** Recognition confidence in the `0..1` range. */
  score: number;
  /** Optional DBNet detection confidence in the `0..1` range. */
  detectionScore?: number;
  /** Oriented text quadrilateral in source-image pixels. */
  polygon: RemotePoint[];
}

/** Metadata returned when a page is uploaded or cached by any inference endpoint. */
export interface RemotePageUploadResult {
  /** Cache key for the uploaded page. */
  imageId: string;
  /** Decoded page width in pixels. */
  width: number;
  /** Decoded page height in pixels. */
  height: number;
  /** Seconds until the gateway may evict the cached page. */
  expiresInSec?: number;
}

/** Response from `POST /api/v1/ocr`. */
export interface RemoteOcrResult {
  /** Cache key returned when the server cached the uploaded page. */
  imageId?: string;
  /** Decoded page width in pixels. */
  width?: number;
  /** Decoded page height in pixels. */
  height?: number;
  /** Server-side OCR duration in milliseconds. */
  timingMs?: number;
  /** Raw detected lines in source-image pixel coordinates. */
  lines: RemoteOcrLine[];
}

/** Bit-packed cropped region of a bubble segmentation mask. */
export interface RemoteProtoMask {
  /** Grid x offset of the cropped region. */
  gx: number;
  /** Grid y offset of the cropped region. */
  gy: number;
  /** Cropped region width in grid cells. */
  gw: number;
  /** Cropped region height in grid cells. */
  gh: number;
  /** MSB-first packed mask bits. */
  bitsBase64: string;
}

/** One bubble detection returned by the gateway. */
export interface RemoteBubble {
  /** Bounding-box x in source pixels. */
  x: number;
  /** Bounding-box y in source pixels. */
  y: number;
  /** Bounding-box width in source pixels. */
  w: number;
  /** Bounding-box height in source pixels. */
  h: number;
  /** Detection confidence in the `0..1` range. */
  score: number;
  /** Optional cropped prototype mask; absent on box-only servers. */
  protoMask?: RemoteProtoMask;
}

/** Response from `POST /api/v1/bubble`. */
export interface RemoteBubbleResult {
  /** Cache key returned when the server cached the uploaded page. */
  imageId?: string;
  /** Server-side bubble inference duration in milliseconds. */
  timingMs?: number;
  /** Grid size used by `protoMask` offsets. */
  maskGridSize?: number;
  /** Detected bubbles in source-image pixel coordinates. */
  bubbles: RemoteBubble[];
}

/** One cleaned patch crop returned by an inpaint endpoint. */
export interface RemoteInpaintPatch {
  /** Absolute x position of the patch in the source image. */
  x: number;
  /** Absolute y position of the patch in the source image. */
  y: number;
  /** Patch width in pixels. */
  w: number;
  /** Patch height in pixels. */
  h: number;
  /** MIME type of `dataBase64`. */
  mime: string;
  /** Base64-encoded cleaned patch pixels. */
  dataBase64: string;
}

/** Response from `POST /api/v1/inpaint` and `POST /api/v1/inpaint/patches`. */
export interface RemoteInpaintResult {
  /** Server-side inpaint duration in milliseconds. */
  timingMs?: number;
  /** Cleaned patch crops with absolute source coordinates. */
  patches: RemoteInpaintPatch[];
}

/** Response from `POST /api/v1/inpaint/mask`, used by Studio brush strokes. */
export interface RemoteMaskResult {
  /** Server-side inpaint duration in milliseconds. */
  timingMs?: number;
  /** MIME type of the cleaned image payload. */
  mime: string;
  /** Base64-encoded cleaned image. */
  dataBase64: string;
}

/** One patch crop and its patch-local polygons sent to `/api/v1/inpaint/patches`. */
export interface RemoteInpaintRequestPatch {
  /** Absolute x position of the crop in the source image. */
  x: number;
  /** Absolute y position of the crop in the source image. */
  y: number;
  /** Crop width in pixels. */
  w: number;
  /** Crop height in pixels. */
  h: number;
  /** Text polygons translated into patch-local coordinates. */
  polygons: readonly RemotePoint[][];
  /** Encoded crop pixels. */
  image: Blob;
}

/** Parameters for one OCR request, in cached or upload-mode form. */
export interface RemoteOcrRequest {
  /** Cached page ID; takes precedence over `image` when present. */
  imageId?: string;
  /** Page bytes used when no cached page ID exists. */
  image?: Blob;
  /** Ask the server to cache this upload and return an `imageId`. */
  cacheImage?: boolean;
  /** Source language hint forwarded to the OCR model. */
  sourceLang?: string;
}

/** Parameters for one bubble request, in cached or upload-mode form. */
export interface RemoteBubbleRequest {
  /** Cached page ID; takes precedence over `image` when present. */
  imageId?: string;
  /** Page bytes used when no cached page ID exists. */
  image?: Blob;
  /** Ask the server to cache this upload and return an `imageId`. */
  cacheImage?: boolean;
}

/** Parameters for inpaint inference against a page already cached on the server. */
export interface RemoteInpaintCachedRequest {
  /** Cached page ID. */
  imageId: string;
  /** Text polygons in source-image pixel coordinates. */
  polygons: readonly RemotePoint[][];
  /** Requested patch MIME type; defaults to WebP. */
  responseFormat?: 'webp' | 'png';
  /** Requested lossy quality in the `0..100` range; defaults to 92. */
  quality?: number;
}

/** Parameters for inpaint inference on locally cropped 64px-bucket patches. */
export interface RemoteInpaintPatchesRequest {
  /** Patch crops with patch-local polygons. */
  patches: readonly RemoteInpaintRequestPatch[];
  /** Requested patch MIME type; defaults to WebP. */
  responseFormat?: 'webp' | 'png';
  /** Requested lossy quality in the `0..100` range; defaults to 92. */
  quality?: number;
}

/** Parameters for Studio brush-mask inpainting. */
export interface RemoteInpaintMaskRequest {
  /** Crop containing the pixels to clean. */
  image: Blob;
  /** Grayscale mask where white marks pixels to erase. */
  mask: Blob;
  /** Requested output MIME type; defaults to PNG. */
  responseFormat?: 'webp' | 'png';
}

/** Smallest shape of a JSON object read from an untrusted gateway response. */
type JsonRecord = Record<string, unknown>;

/**
 * Bearer-token HTTP client for the Remote GPU Gateway protocol v1.
 *
 * A single instance is cheap and safe to share across managers; it holds no per-request state.
 */
export class RemoteServerClient {
  /** Fetch implementation used for every request; injectable for tests and non-window runtimes. */
  private readonly fetchImpl: typeof fetch;

  /**
   * Creates a client around a fetch implementation.
   *
   * @param fetchImpl - Optional fetch replacement; defaults to a wrapper around `globalThis.fetch`.
   */
  constructor(fetchImpl?: typeof fetch) {
    this.fetchImpl = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  /**
   * Fetches the gateway's advertised capabilities.
   *
   * @param connection - Server base URL and Bearer token.
   * @returns The validated capability snapshot.
   * @throws {@link RemoteServerError} on transport, auth, protocol, or payload failure.
   */
  async fetchCapabilities(connection: RemoteServerConnection): Promise<RemoteServerCapabilities> {
    const response = await this.send(connection, 'capability discovery', `${API_BASE_PATH}/capabilities`, {
      method: 'GET',
    }, CAPABILITIES_TIMEOUT_MS);
    const body = await this.readJson(response, connection, 'capability discovery');
    return parseCapabilities(body, connection.serverName);
  }

  /**
   * Fetches the gateway's optional health snapshot.
   *
   * @param connection - Server base URL and Bearer token.
   * @returns The raw health object; its shape is deliberately left to diagnostics UI.
   * @throws {@link RemoteServerError} on transport or HTTP failure.
   */
  async fetchHealth(connection: RemoteServerConnection): Promise<Record<string, unknown>> {
    const response = await this.send(connection, 'health probe', `${API_BASE_PATH}/health`, {
      method: 'GET',
    }, HEALTH_TIMEOUT_MS);
    return this.readJson(response, connection, 'health probe');
  }

  /**
   * Uploads a page and stores it in the gateway's ephemeral page cache.
   *
   * @param config - Endpoint whose server receives the upload.
   * @param image - Encoded WebP, JPEG, or PNG page bytes.
   * @returns Cache metadata for the uploaded page.
   * @throws {@link RemoteServerError} when the upload is rejected or the response is malformed.
   */
  async uploadPage(config: RemoteEndpointConfig, image: Blob): Promise<RemotePageUploadResult> {
    const response = await this.send(config, 'page upload', `${API_BASE_PATH}/pages`, {
      method: 'POST',
      headers: { 'Content-Type': image.type || 'application/octet-stream' },
      body: image,
    }, PAGE_TIMEOUT_MS);
    const body = await this.readJson(response, config, 'page upload');
    const result = parsePageUpload(body, config.serverName);
    return result;
  }

  /**
   * Evicts one cached page from the gateway.
   *
   * @param config - Endpoint whose server owns the cached page.
   * @param imageId - Cache key returned by an earlier upload.
   * @returns Nothing; a 2xx response is treated as success.
   * @throws {@link RemoteServerError} when the delete request fails.
   */
  async deletePage(config: RemoteEndpointConfig, imageId: string): Promise<void> {
    await this.send(
      config,
      'page delete',
      `${API_BASE_PATH}/pages/${encodeURIComponent(imageId)}`,
      { method: 'DELETE' },
      PAGE_TIMEOUT_MS,
    );
  }

  /**
   * Runs OCR either against a cached page or against uploaded bytes.
   *
   * @param config - Endpoint carrying the OCR model ID.
   * @param request - Cached-page ID or page bytes plus optional source language.
   * @returns Raw unmerged OCR lines and optional cache metadata.
   * @throws {@link RemoteServerError} on transport, HTTP, or payload failure.
   */
  async runOcr(config: RemoteEndpointConfig, request: RemoteOcrRequest): Promise<RemoteOcrResult> {
    const response = request.imageId
      ? await this.sendJson(config, 'OCR', `${API_BASE_PATH}/ocr`, {
          imageId: request.imageId,
          model: config.modelId,
          sourceLang: request.sourceLang,
        }, OCR_TIMEOUT_MS)
      : await this.sendUpload(config, 'OCR', `${API_BASE_PATH}/ocr`, request.image, {
          model: config.modelId,
          sourceLang: request.sourceLang,
          cacheImage: request.cacheImage === true,
        }, OCR_TIMEOUT_MS);

    const body = await this.readJson(response, config, 'OCR');
    const lines = parseOcrLines(body, config.serverName);
    return { ...parsePageMetadata(body), lines };
  }

  /**
   * Runs bubble/layout detection either against a cached page or against uploaded bytes.
   *
   * @param config - Endpoint carrying the bubble model ID.
   * @param request - Cached-page ID or page bytes.
   * @returns Detected bubbles, optionally carrying bit-packed prototype masks.
   * @throws {@link RemoteServerError} on transport, HTTP, or payload failure.
   */
  async runBubble(
    config: RemoteEndpointConfig,
    request: RemoteBubbleRequest,
  ): Promise<RemoteBubbleResult> {
    const response = request.imageId
      ? await this.sendJson(config, 'bubble detection', `${API_BASE_PATH}/bubble`, {
          imageId: request.imageId,
          model: config.modelId,
        }, BUBBLE_TIMEOUT_MS)
      : await this.sendUpload(config, 'bubble detection', `${API_BASE_PATH}/bubble`, request.image, {
          model: config.modelId,
          cacheImage: request.cacheImage === true,
        }, BUBBLE_TIMEOUT_MS);

    const body = await this.readJson(response, config, 'bubble detection');
    const bubbles = parseBubbles(body, config.serverName);
    const result: RemoteBubbleResult = { ...parsePageMetadata(body), bubbles };
    if (typeof body.maskGridSize === 'number') result.maskGridSize = body.maskGridSize;
    return result;
  }

  /**
   * Runs inpaint inference against a page already cached on the server.
   *
   * @param config - Endpoint carrying the inpaint model ID.
   * @param request - Cached page ID, source-coordinate polygons, and response encoding hints.
   * @returns Cleaned patch crops with absolute source coordinates.
   * @throws {@link RemoteServerError} on transport, HTTP, or payload failure.
   */
  async runInpaintCached(
    config: RemoteEndpointConfig,
    request: RemoteInpaintCachedRequest,
  ): Promise<RemoteInpaintResult> {
    const response = await this.sendJson(config, 'inpaint', `${API_BASE_PATH}/inpaint`, {
      imageId: request.imageId,
      model: config.modelId,
      polygons: request.polygons,
      responseFormat: request.responseFormat ?? 'webp',
      quality: request.quality ?? 92,
    }, INPAINT_TIMEOUT_MS);
    return this.readInpaintResult(response, config);
  }

  /**
   * Runs inpaint inference on locally cropped 64px-bucket patches.
   *
   * @param config - Endpoint carrying the inpaint model ID.
   * @param request - Patch crops with patch-local polygons and response encoding hints.
   * @returns Cleaned patch crops with absolute source coordinates.
   * @throws {@link RemoteServerError} on transport, HTTP, or payload failure.
   */
  async runInpaintPatches(
    config: RemoteEndpointConfig,
    request: RemoteInpaintPatchesRequest,
  ): Promise<RemoteInpaintResult> {
    const form = new FormData();
    form.append(
      'meta',
      JSON.stringify({
        model: config.modelId,
        responseFormat: request.responseFormat ?? 'webp',
        quality: request.quality ?? 92,
        patches: request.patches.map((patch) => ({
          x: patch.x,
          y: patch.y,
          w: patch.w,
          h: patch.h,
          polygons: patch.polygons,
        })),
      }),
    );
    request.patches.forEach((patch, index) => {
      form.append(`patch_${index}`, patch.image, `patch_${index}.webp`);
    });

    const response = await this.send(config, 'inpaint', `${API_BASE_PATH}/inpaint/patches`, {
      method: 'POST',
      body: form,
    }, INPAINT_TIMEOUT_MS);
    return this.readInpaintResult(response, config);
  }

  /**
   * Runs Studio brush-mask inpainting on one crop.
   *
   * @param config - Endpoint carrying the inpaint model ID.
   * @param request - Crop bytes, grayscale mask bytes, and requested output format.
   * @returns One cleaned image payload.
   * @throws {@link RemoteServerError} on transport, HTTP, or payload failure.
   */
  async runInpaintMask(
    config: RemoteEndpointConfig,
    request: RemoteInpaintMaskRequest,
  ): Promise<RemoteMaskResult> {
    const form = new FormData();
    form.append('image', request.image, 'image.png');
    form.append('mask', request.mask, 'mask.png');
    form.append(
      'meta',
      JSON.stringify({
        model: config.modelId,
        responseFormat: request.responseFormat ?? 'png',
      }),
    );

    const response = await this.send(config, 'mask inpaint', `${API_BASE_PATH}/inpaint/mask`, {
      method: 'POST',
      body: form,
    }, INPAINT_TIMEOUT_MS);
    const body = await this.readJson(response, config, 'mask inpaint');
    if (typeof body.dataBase64 !== 'string' || typeof body.mime !== 'string') {
      throw invalidResponse(config.serverName, 'mask inpaint', 'mime and dataBase64');
    }
    return { ...parseTiming(body), mime: body.mime, dataBase64: body.dataBase64 };
  }

  /**
   * Parses one inpaint response body.
   *
   * @param response - Successful HTTP response.
   * @param config - Endpoint that produced the response.
   * @returns Validated inpaint patches.
   * @throws {@link RemoteServerError} when the payload is malformed.
   */
  private async readInpaintResult(
    response: Response,
    config: RemoteEndpointConfig,
  ): Promise<RemoteInpaintResult> {
    const body = await this.readJson(response, config, 'inpaint');
    const patches = parseInpaintPatches(body, config.serverName);
    return { ...parseTiming(body), patches };
  }

  /**
   * Sends a JSON request and returns the successful response.
   *
   * @param config - Endpoint whose server receives the request.
   * @param operation - Human-readable operation used in errors.
   * @param path - Gateway path beginning with `/api/v1`.
   * @param payload - JSON-serializable request body.
   * @param timeoutMs - Request timeout in milliseconds.
   * @returns The successful HTTP response.
   * @throws {@link RemoteServerError} on transport, HTTP, or serialization failure.
   */
  private async sendJson(
    config: RemoteEndpointConfig,
    operation: string,
    path: string,
    payload: JsonRecord,
    timeoutMs: number,
  ): Promise<Response> {
    return await this.send(config, operation, path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, timeoutMs);
  }

  /**
   * Sends a multipart upload request for an inference endpoint.
   *
   * @param config - Endpoint whose server receives the request.
   * @param operation - Human-readable operation used in errors.
   * @param path - Gateway path beginning with `/api/v1`.
   * @param image - Encoded page bytes; required by the caller.
   * @param meta - Metadata object serialized into the multipart `meta` part.
   * @param timeoutMs - Request timeout in milliseconds.
   * @returns The successful HTTP response.
   * @throws {@link RemoteServerError} when no image was supplied or transport fails.
   */
  private async sendUpload(
    config: RemoteEndpointConfig,
    operation: string,
    path: string,
    image: Blob | undefined,
    meta: JsonRecord,
    timeoutMs: number,
  ): Promise<Response> {
    if (!image) {
      throw new RemoteServerError(
        `${config.serverName} ${operation} needs either a cached imageId or page bytes.`,
        { code: 'INVALID_IMAGE', serverName: config.serverName },
      );
    }

    const form = new FormData();
    form.append('image', image, 'page.webp');
    form.append('meta', JSON.stringify(meta));
    return await this.send(config, operation, path, { method: 'POST', body: form }, timeoutMs);
  }

  /**
   * Sends one authenticated request with a timeout and normalized transport failures.
   *
   * @param connection - Server base URL and Bearer token.
   * @param operation - Human-readable operation used in errors.
   * @param path - Gateway path beginning with `/api/v1`.
   * @param init - Fetch options, excluding headers and signal.
   * @param timeoutMs - Request timeout in milliseconds.
   * @returns The successful HTTP response.
   * @throws {@link RemoteServerError} on timeout, network failure, or non-2xx status.
   */
  private async send(
    connection: RemoteServerConnection,
    operation: string,
    path: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const url = `${connection.baseUrl.replace(/\/+$/, '')}${path}`;
    const headers = buildHeaders(connection, init.headers);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw transportError(error, connection.serverName, operation, timeoutMs);
    }

    if (!response.ok) throw await httpError(response, connection.serverName, operation);
    return response;
  }

  /**
   * Reads and validates one JSON response body.
   *
   * @param response - Successful HTTP response.
   * @param connection - Server that produced the response.
   * @param operation - Human-readable operation used in errors.
   * @returns The decoded JSON object.
   * @throws {@link RemoteServerError} with code `INVALID_RESPONSE` when the body is not an object.
   */
  private async readJson(
    response: Response,
    connection: RemoteServerConnection,
    operation: string,
  ): Promise<JsonRecord> {
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new RemoteServerError(
        `${connection.serverName} returned invalid JSON for ${operation}.`,
        {
          code: 'INVALID_RESPONSE',
          serverName: connection.serverName,
          httpStatus: response.status,
          cause: error,
        },
      );
    }

    if (!isRecord(body)) throw invalidResponse(connection.serverName, operation, 'a JSON object');
    return body;
  }
}

/**
 * Builds request headers with protocol and optional Bearer auth.
 *
 * @param connection - Server base URL and Bearer token.
 * @param additional - Headers supplied by one endpoint call.
 * @returns A complete header record.
 */
function buildHeaders(
  connection: RemoteServerConnection,
  additional: HeadersInit | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    [PROTOCOL_HEADER]: String(REMOTE_PROTOCOL_VERSION),
  };
  if (connection.apiKey) headers.Authorization = `Bearer ${connection.apiKey}`;

  if (additional) {
    const entries =
      additional instanceof Headers
        ? Array.from(additional.entries())
        : Array.isArray(additional)
          ? additional
          : Object.entries(additional);
    for (const [name, value] of entries) headers[name] = value;
  }
  return headers;
}

/**
 * Converts a transport exception into a structured server error.
 *
 * @param error - Value thrown by fetch.
 * @param serverName - Server nickname used in the message.
 * @param operation - Operation that failed.
 * @param timeoutMs - Timeout applied to the request.
 * @returns A structured timeout or network error.
 */
function transportError(
  error: unknown,
  serverName: string,
  operation: string,
  timeoutMs: number,
): RemoteServerError {
  const name = isRecord(error) && typeof error.name === 'string' ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new RemoteServerError(
      `${serverName} did not answer ${operation} within ${timeoutMs / 1_000}s.`,
      { code: 'TIMEOUT', serverName, cause: error },
    );
  }
  return new RemoteServerError(
    `${serverName} could not be reached for ${operation}. Check the Base URL and the tunnel.`,
    { code: 'NETWORK_ERROR', serverName, cause: error },
  );
}

/**
 * Builds a structured error from a non-2xx gateway response.
 *
 * @param response - Failed HTTP response.
 * @param serverName - Server nickname used in the message.
 * @param operation - Operation that failed.
 * @returns The classified server error.
 */
async function httpError(
  response: Response,
  serverName: string,
  operation: string,
): Promise<RemoteServerError> {
  const raw = await response.text().catch(() => '');
  const parsed = parseJson(raw);
  const details = isRecord(parsed) && isRecord(parsed[ERROR_FIELD]) ? parsed[ERROR_FIELD] : null;
  const code =
    details && typeof details.code === 'string' ? details.code : statusToCode(response.status);
  const serverMessage =
    details && typeof details.message === 'string' && details.message.trim()
      ? details.message.trim()
      : response.statusText || 'Request failed';

  return new RemoteServerError(
    `${serverName} ${operation} failed with HTTP ${response.status}: ${serverMessage}`,
    { code, serverName, httpStatus: response.status },
  );
}

/**
 * Maps an HTTP status to the protocol's stable error code set.
 *
 * @param status - HTTP response status.
 * @returns A protocol error code.
 */
function statusToCode(status: number): string {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return MODEL_NOT_FOUND_CODE;
  if (status === 413) return IMAGE_TOO_LARGE_CODE;
  if (status >= 500) return 'UPSTREAM_UNAVAILABLE';
  return 'HTTP_ERROR';
}

/**
 * Parses JSON text without throwing.
 *
 * @param raw - Response body text.
 * @returns The parsed value, or `null` when the text is not JSON.
 */
function parseJson(raw: string): unknown {
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Checks whether a value is a plain object record.
 *
 * @param value - Value read from JSON.
 * @returns True for non-array objects.
 */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks whether a JSON value is a finite number.
 *
 * @param value - Value read from an untrusted response.
 * @returns True for finite numeric values.
 */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Validates and reads the capability response.
 *
 * @param body - Parsed capability JSON.
 * @param serverName - Server nickname used in errors.
 * @returns The validated capability snapshot.
 * @throws {@link RemoteServerError} when required fields are missing.
 */
function parseCapabilities(body: JsonRecord, serverName: string): RemoteServerCapabilities {
  const valid =
    typeof body.protocolVersion === 'number' &&
    typeof body.serverName === 'string' &&
    Array.isArray(body.ocr) &&
    Array.isArray(body.bubble) &&
    Array.isArray(body.inpaint) &&
    Array.isArray(body.translate);
  if (!valid) {
    throw invalidResponse(
      serverName,
      'capability discovery',
      'protocolVersion, serverName, and four model arrays',
    );
  }
  return body as unknown as RemoteServerCapabilities;
}

/**
 * Reads and validates the required page metadata fields.
 *
 * @param body - Parsed upload response body.
 * @param serverName - Server nickname used in errors.
 * @returns Validated cache metadata.
 * @throws {@link RemoteServerError} when `imageId`, width, or height is missing.
 */
function parsePageUpload(body: JsonRecord, serverName: string): RemotePageUploadResult {
  if (
    typeof body.imageId !== 'string' ||
    !body.imageId ||
    typeof body.width !== 'number' ||
    typeof body.height !== 'number'
  ) {
    throw invalidResponse(serverName, 'page upload', 'imageId, width, and height');
  }
  const result: RemotePageUploadResult = {
    imageId: body.imageId,
    width: body.width,
    height: body.height,
  };
  if (typeof body.expiresInSec === 'number') result.expiresInSec = body.expiresInSec;
  return result;
}

/**
 * Reads optional cache metadata returned alongside inference results.
 *
 * @param body - Parsed inference response body.
 * @returns Only the metadata fields that are present and well typed.
 */
function parsePageMetadata(body: JsonRecord): {
  imageId?: string;
  width?: number;
  height?: number;
  timingMs?: number;
} {
  const metadata: { imageId?: string; width?: number; height?: number; timingMs?: number } = {};
  if (typeof body.imageId === 'string' && body.imageId) metadata.imageId = body.imageId;
  if (typeof body.width === 'number') metadata.width = body.width;
  if (typeof body.height === 'number') metadata.height = body.height;
  return { ...metadata, ...parseTiming(body) };
}

/**
 * Reads the optional server-side timing field.
 *
 * @param body - Parsed inference response body.
 * @returns `timingMs` when present and numeric.
 */
function parseTiming(body: JsonRecord): { timingMs?: number } {
  return typeof body.timingMs === 'number' ? { timingMs: body.timingMs } : {};
}

/**
 * Reads a required array field from a response body.
 *
 * @param body - Parsed response body.
 * @param field - Required array property name.
 * @param serverName - Server nickname used in errors.
 * @param operation - Human-readable operation used in errors.
 * @returns The array, typed as requested.
 * @throws {@link RemoteServerError} with code `INVALID_RESPONSE` when the field is not an array.
 */
function parseArrayField<T>(
  body: JsonRecord,
  field: string,
  serverName: string,
  operation: string,
): T[] {
  const value = body[field];
  if (!Array.isArray(value)) throw invalidResponse(serverName, operation, field);
  return value as T[];
}

/**
 * Validates every OCR line before it reaches geometry or rendering code.
 *
 * @param body - Parsed OCR response body.
 * @param serverName - Server nickname used in errors.
 * @returns Lines whose text is a string and whose score is finite.
 * @throws `RemoteServerError` with code `INVALID_RESPONSE` when a line is malformed.
 */
function parseOcrLines(body: JsonRecord, serverName: string): RemoteOcrLine[] {
  const lines = parseArrayField<unknown>(body, 'lines', serverName, 'OCR');
  for (const line of lines) {
    if (
      !isRecord(line) ||
      typeof line.text !== 'string' ||
      !isFiniteNumber(line.score)
    ) {
      throw invalidResponse(serverName, 'OCR', 'lines with text and a finite score');
    }
  }
  return lines as RemoteOcrLine[];
}

/**
 * Validates every bubble before its coordinates reach geometry code.
 *
 * @param body - Parsed bubble response body.
 * @param serverName - Server nickname used in errors.
 * @returns Bubbles whose box and confidence fields are finite.
 * @throws `RemoteServerError` with code `INVALID_RESPONSE` when a bubble is malformed.
 */
function parseBubbles(body: JsonRecord, serverName: string): RemoteBubble[] {
  const bubbles = parseArrayField<unknown>(
    body,
    'bubbles',
    serverName,
    'bubble detection',
  );
  for (const bubble of bubbles) {
    if (
      !isRecord(bubble) ||
      !isFiniteNumber(bubble.x) ||
      !isFiniteNumber(bubble.y) ||
      !isFiniteNumber(bubble.w) ||
      !isFiniteNumber(bubble.h) ||
      !isFiniteNumber(bubble.score)
    ) {
      throw invalidResponse(
        serverName,
        'bubble detection',
        'bubbles with finite x, y, w, h, and score',
      );
    }
  }
  return bubbles as RemoteBubble[];
}

/**
 * Validates every inpaint patch before its pixels are decoded for compositing.
 *
 * @param body - Parsed inpaint response body.
 * @param serverName - Server nickname used in errors.
 * @returns Patches with finite bounds and non-empty base64 pixel data.
 * @throws `RemoteServerError` with code `INVALID_RESPONSE` when a patch is malformed.
 */
function parseInpaintPatches(body: JsonRecord, serverName: string): RemoteInpaintPatch[] {
  const patches = parseArrayField<unknown>(body, 'patches', serverName, 'inpaint');
  for (const patch of patches) {
    if (
      !isRecord(patch) ||
      !isFiniteNumber(patch.x) ||
      !isFiniteNumber(patch.y) ||
      !isFiniteNumber(patch.w) ||
      !isFiniteNumber(patch.h) ||
      typeof patch.dataBase64 !== 'string' ||
      patch.dataBase64.length === 0
    ) {
      throw invalidResponse(
        serverName,
        'inpaint',
        'patches with finite x, y, w, h, and non-empty dataBase64',
      );
    }
  }
  return patches as RemoteInpaintPatch[];
}

/**
 * Builds an invalid-response error with a stable code.
 *
 * @param serverName - Server nickname used in the message.
 * @param operation - Operation whose payload was malformed.
 * @param expected - Missing or malformed field description.
 * @returns A structured `INVALID_RESPONSE` error.
 */
function invalidResponse(
  serverName: string,
  operation: string,
  expected: string,
): RemoteServerError {
  return new RemoteServerError(
    `${serverName} returned an invalid ${operation} response; expected ${expected}.`,
    { code: 'INVALID_RESPONSE', serverName },
  );
}
