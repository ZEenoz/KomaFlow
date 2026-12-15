/**
 * Encodes page images for upload to a Remote GPU server and composites returned inpaint patches.
 *
 * Uploads keep the source at its original pixel size: no rescaling happens here, so remote OCR
 * polygons, bubble masks, and inpaint patch coordinates map 1:1 onto the original image.
 */

import { RemoteServerError } from '../services/RemoteServerClient';
import type { RemoteInpaintPatch } from '../services/RemoteServerClient';

/** WebP's maximum supported edge length in pixels. */
const WEBP_MAX_EDGE_PX = 16_383;

/** Lossy encoder quality shared by WebP and the JPEG fallback. */
const UPLOAD_QUALITY = 0.92;

/** Default maximum accepted total pixel count for one uploaded page. */
const DEFAULT_MAX_IMAGE_MEGAPIXELS = 25;

/** Default maximum accepted single image edge for one uploaded page. */
const DEFAULT_MAX_IMAGE_EDGE_PX = 32_768;

/** Number of pixels in one megapixel as advertised by the gateway protocol. */
const PIXELS_PER_MEGAPIXEL = 1_000_000;

/** MIME type used for lossy WebP uploads. */
const WEBP_MIME = 'image/webp';

/** MIME type used when an image is too tall for WebP or WebP encoding is unavailable. */
const JPEG_MIME = 'image/jpeg';

/** MIME type used for the lossless composited inpaint result. */
const PNG_MIME = 'image/png';

/** MIME type used when a patch response omits its own MIME type. */
const FALLBACK_PATCH_MIME = 'image/png';

/** Label used in errors raised before a server name is known. */
const DEFAULT_SERVER_LABEL = 'Remote GPU server';

/** Uploaded image MIME types supported by the Remote GPU gateway. */
export type RemoteUploadMime = 'image/webp' | 'image/jpeg';

/** Optional overrides applied while encoding a page for upload. */
export interface RemoteUploadEncodeOptions {
  /** Forces one MIME type instead of choosing it from the image dimensions. */
  mime?: RemoteUploadMime;
  /** Whether the runtime can encode WebP; defaults to an OffscreenCanvas capability check. */
  webpSupported?: boolean;
  /** Encoder quality in the `0..1` range; defaults to 0.92. */
  quality?: number;
  /** Server label used in encoding error messages. */
  serverName?: string;
}

/** Canvas implementations available to the offscreen runtime and to jsdom-based tests. */
export type RasterCanvas = OffscreenCanvas | HTMLCanvasElement;

/** 2D context shared by OffscreenCanvas and HTMLCanvasElement. */
type RasterContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/**
 * Selects the upload MIME type for an image.
 *
 * WebP is preferred because it keeps mobile manga pages small, but its format limit is 16,383 px
 * per edge. Tall webtoon strips therefore use JPEG, which supports up to 65,535 px per edge.
 *
 * @param width - Source image width in pixels.
 * @param height - Source image height in pixels.
 * @param webpSupported - Whether the runtime can encode WebP.
 * @returns The MIME type to request from the encoder.
 */
export function selectRemoteUploadMime(
  width: number,
  height: number,
  webpSupported: boolean,
): RemoteUploadMime {
  return webpSupported && Math.max(width, height) <= WEBP_MAX_EDGE_PX ? WEBP_MIME : JPEG_MIME;
}

/**
 * Rejects an upload that exceeds the server's advertised image limits.
 *
 * The check runs before encoding so a too-large page fails without spending CPU on a lossy encode
 * that the gateway would reject anyway.
 *
 * @param width - Source image width in pixels.
 * @param height - Source image height in pixels.
 * @param serverName - Server nickname used in the actionable error message.
 * @param maxMp - Maximum accepted megapixels; defaults to 25.
 * @param maxEdge - Maximum accepted single edge in pixels; defaults to 32,768.
 * @throws `RemoteServerError` with code `IMAGE_TOO_LARGE` when either limit is exceeded, or
 * `INVALID_IMAGE` when the dimensions are not positive integers.
 */
export function assertRemoteImageWithinLimits(
  width: number,
  height: number,
  serverName: string,
  maxMp: number = DEFAULT_MAX_IMAGE_MEGAPIXELS,
  maxEdge: number = DEFAULT_MAX_IMAGE_EDGE_PX,
): void {
  validateDimensions(width, height, serverName);

  const megapixels = (width * height) / PIXELS_PER_MEGAPIXEL;
  const edge = Math.max(width, height);
  if (megapixels > maxMp || edge > maxEdge) {
    throw new RemoteServerError(
      `${serverName} accepts at most ${maxMp} MP and ${maxEdge} px per edge, but this page is ` +
        `${formatMegapixels(megapixels)} MP (${width}×${height}).`,
      { code: 'IMAGE_TOO_LARGE', serverName },
    );
  }
}

/**
 * Encodes a page image for upload without changing its pixel dimensions.
 *
 * The encoder uses WebP at quality 0.92 for images whose longest edge fits the WebP limit and falls
 * back to JPEG at the same quality for tall strips or runtimes without a WebP encoder.
 *
 * @param image - Raw encoded source bytes or an already-built image blob.
 * @param width - Source width in pixels; must match the decoded bitmap width.
 * @param height - Source height in pixels; must match the decoded bitmap height.
 * @param options - Optional encoder overrides.
 * @returns A compressed image blob accepted by `POST /api/v1/pages` and upload-mode endpoints.
 * @throws `RemoteServerError` when the bitmap cannot be decoded, dimensions do not match, or
 * no supported encoder is available.
 */
export async function encodeRemoteUploadBlob(
  image: ArrayBuffer | Blob,
  width: number,
  height: number,
  options: RemoteUploadEncodeOptions = {},
): Promise<Blob> {
  const serverName = options.serverName ?? DEFAULT_SERVER_LABEL;
  validateDimensions(width, height, serverName);

  const webpSupported = options.webpSupported ?? isWebpEncodingSupported();
  const mime = options.mime ?? selectRemoteUploadMime(width, height, webpSupported);
  const quality = options.quality ?? UPLOAD_QUALITY;
  const sourceBlob = image instanceof Blob ? image : new Blob([image]);
  const bitmap = await decodeBitmap(sourceBlob, serverName);

  try {
    if (bitmap.width !== width || bitmap.height !== height) {
      throw new RemoteServerError(
        `${serverName} upload expected a ${width}×${height} image but decoded ` +
          `${bitmap.width}×${bitmap.height}; uploads must not be rescaled.`,
        { code: 'INVALID_IMAGE', serverName },
      );
    }

    const canvas = createRasterCanvas(width, height, serverName);
    const context = getRasterContext(canvas, serverName);
    context.drawImage(bitmap, 0, 0);

    let blob = await encodeCanvas(canvas, mime, quality, serverName);
    if (mime === WEBP_MIME && blob.type !== WEBP_MIME) {
      // Some runtimes report WebP support but return another type; JPEG is the guaranteed fallback.
      blob = await encodeCanvas(canvas, JPEG_MIME, quality, serverName);
    }
    if (blob.type !== WEBP_MIME && blob.type !== JPEG_MIME) {
      throw new RemoteServerError(
        `${serverName} upload could not encode this page as WebP or JPEG.`,
        { code: 'ENCODING_FAILED', serverName },
      );
    }
    return blob;
  } finally {
    bitmap.close();
  }
}

/** True source-image region a returned inpaint patch is allowed to paint over. */
export interface RemoteInpaintSourceRegion {
  /** Absolute left edge of the painted region in source-image pixels. */
  x: number;
  /** Absolute top edge of the painted region in source-image pixels. */
  y: number;
  /** Non-padded width of the region in pixels. */
  w: number;
  /** Non-padded height of the region in pixels. */
  h: number;
}

/**
 * Composites server-cleaned inpaint patches back onto the source page.
 *
 * Patches carry absolute source-image coordinates, so each crop is drawn at its returned `x`/`y`
 * without scaling. A patch uploaded at bucket-snapped size can be larger than the real image region
 * it covers; `sourceRegions` supplies that non-padded extent so transparent or opaque padding bands
 * never overwrite untouched artwork. Every draw is clipped to the canvas bounds, which also keeps
 * cached-mode coordinates from a stale or malformed server from painting outside the page.
 *
 * The result is losslessly encoded as PNG to avoid re-compressing the untouched areas of the page.
 *
 * @param sourceImageBuffer - Original page bytes the patches were derived from.
 * @param patches - Server-returned patch crops with absolute positions.
 * @param sourceRegions - Optional per-patch regions aligned with `patches`; omitted entries fall
 *   back to the returned patch dimensions.
 * @returns PNG bytes of the cleaned page; the original buffer is returned when there are no patches.
 * @throws `RemoteServerError` when a patch payload cannot be decoded or the page cannot be
 * encoded.
 */
export async function compositeInpaintPatches(
  sourceImageBuffer: ArrayBuffer,
  patches: RemoteInpaintPatch[],
  sourceRegions: readonly RemoteInpaintSourceRegion[] = [],
): Promise<ArrayBuffer> {
  if (patches.length === 0) return sourceImageBuffer;

  const sourceBitmap = await decodeBitmap(
    new Blob([sourceImageBuffer]),
    DEFAULT_SERVER_LABEL,
  );
  try {
    const canvas = createRasterCanvas(sourceBitmap.width, sourceBitmap.height, DEFAULT_SERVER_LABEL);
    const context = getRasterContext(canvas, DEFAULT_SERVER_LABEL);
    context.drawImage(sourceBitmap, 0, 0);

    for (let index = 0; index < patches.length; index += 1) {
      const patch = patches[index];
      const patchBitmap = await decodeBitmap(
        new Blob([decodeBase64(patch.dataBase64)], {
          type: patch.mime || FALLBACK_PATCH_MIME,
        }),
        DEFAULT_SERVER_LABEL,
      );
      try {
        const requested = sourceRegions[index];
        const matchesPatch = requested?.x === patch.x && requested?.y === patch.y;
        const targetW = matchesPatch ? requested.w : patch.w;
        const targetH = matchesPatch ? requested.h : patch.h;
        const left = Math.max(0, patch.x);
        const top = Math.max(0, patch.y);
        const offsetX = left - patch.x;
        const offsetY = top - patch.y;
        const drawW = Math.min(targetW, patch.w, patchBitmap.width) - offsetX;
        const drawH = Math.min(targetH, patch.h, patchBitmap.height) - offsetY;
        const clippedW = Math.min(drawW, canvas.width - left);
        const clippedH = Math.min(drawH, canvas.height - top);
        if (clippedW <= 0 || clippedH <= 0) continue;
        context.drawImage(
          patchBitmap,
          offsetX,
          offsetY,
          clippedW,
          clippedH,
          left,
          top,
          clippedW,
          clippedH,
        );
      } finally {
        patchBitmap.close();
      }
    }

    const blob = await encodeCanvas(canvas, PNG_MIME, UPLOAD_QUALITY, DEFAULT_SERVER_LABEL);
    return await blob.arrayBuffer();
  } finally {
    sourceBitmap.close();
  }
}

/**
 * Encodes a canvas as a lossless PNG source blob before remote compression.
 *
 * @param canvas - Offscreen or DOM canvas holding the page or crop.
 * @param serverName - Server label used in the encoding error.
 * @param action - Verb phrase describing the failed operation, for example
 *   `encode the page for bubble detection`; defaults to a generic encoding description.
 * @returns PNG bytes of the canvas.
 * @throws `RemoteServerError` with code `ENCODING_FAILED` when the canvas encoder fails.
 */
export async function canvasToBlob(
  canvas: RasterCanvas,
  serverName: string,
  action: string = 'encode the canvas as PNG',
): Promise<Blob> {
  try {
    if (typeof (canvas as OffscreenCanvas).convertToBlob === 'function') {
      return await (canvas as OffscreenCanvas).convertToBlob({ type: PNG_MIME });
    }

    return await new Promise<Blob>((resolve, reject) => {
      (canvas as HTMLCanvasElement).toBlob((blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Canvas encoder returned no data.'));
        }
      }, PNG_MIME);
    });
  } catch (error) {
    if (error instanceof RemoteServerError) throw error;
    throw new RemoteServerError(`${serverName} could not ${action}.`, {
      code: 'ENCODING_FAILED',
      serverName,
      cause: error,
    });
  }
}

/**
 * Decodes a base64 payload returned by the gateway.
 *
 * @param dataBase64 - Base64 text, with or without padding.
 * @param serverName - Server label used in the malformed-payload error.
 * @param description - Expected payload contents, for example `prototype-mask data`.
 * @returns Raw payload bytes backed by a fresh `ArrayBuffer`.
 * @throws `RemoteServerError` with code `INVALID_RESPONSE` when the payload is malformed.
 */
export function decodeBase64(
  dataBase64: string,
  serverName: string = DEFAULT_SERVER_LABEL,
  description: string = 'base64 image data',
): Uint8Array<ArrayBuffer> {
  let binary: string;
  try {
    binary = atob(dataBase64);
  } catch (error) {
    throw new RemoteServerError(`${serverName} returned malformed ${description}.`, {
      code: 'INVALID_RESPONSE',
      serverName,
      cause: error,
    });
  }

  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Checks whether this runtime advertises WebP encoding through OffscreenCanvas.
 *
 * @returns True when the offscreen document can request a WebP blob.
 */
function isWebpEncodingSupported(): boolean {
  return (
    typeof OffscreenCanvas !== 'undefined' &&
    typeof OffscreenCanvas.prototype.convertToBlob === 'function'
  );
}

/**
 * Validates that image dimensions describe a real bitmap.
 *
 * @param width - Candidate width in pixels.
 * @param height - Candidate height in pixels.
 * @param serverName - Server label used in the error message.
 * @throws `RemoteServerError` with code `INVALID_IMAGE` for non-positive dimensions.
 */
function validateDimensions(width: number, height: number, serverName: string): void {
  const valid =
    Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0;
  if (!valid) {
    throw new RemoteServerError(
      `${serverName} received an invalid image size (${width}×${height}).`,
      { code: 'INVALID_IMAGE', serverName },
    );
  }
}

/**
 * Formats megapixels for a concise, checkable error message.
 *
 * @param megapixels - Computed pixel count divided by one million.
 * @returns The value with at most two decimal places.
 */
function formatMegapixels(megapixels: number): string {
  return Number.isInteger(megapixels) ? String(megapixels) : megapixels.toFixed(2);
}

/**
 * Decodes encoded image bytes into a bitmap.
 *
 * @param blob - Encoded WebP, JPEG, or PNG bytes.
 * @param serverName - Server label used in the error message.
 * @returns The decoded bitmap, owned by the caller.
 * @throws `RemoteServerError` when bitmap decoding is unavailable or fails.
 */
async function decodeBitmap(blob: Blob, serverName: string): Promise<ImageBitmap> {
  if (typeof createImageBitmap !== 'function') {
    throw new RemoteServerError(
      `${serverName} upload cannot decode images because createImageBitmap is unavailable.`,
      { code: 'ENCODING_FAILED', serverName },
    );
  }

  try {
    return await createImageBitmap(blob);
  } catch (error) {
    throw new RemoteServerError(`${serverName} could not decode the image for upload.`, {
      code: 'INVALID_IMAGE',
      serverName,
      cause: error,
    });
  }
}

/**
 * Creates a canvas that can rasterize the page in the current runtime.
 *
 * @param width - Canvas width in pixels.
 * @param height - Canvas height in pixels.
 * @param serverName - Server label used in the error message.
 * @returns An OffscreenCanvas when available, otherwise a DOM canvas.
 * @throws `RemoteServerError` when no canvas implementation exists.
 */
function createRasterCanvas(width: number, height: number, serverName: string): RasterCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new RemoteServerError(
    `${serverName} upload cannot encode images because no canvas implementation is available.`,
    { code: 'ENCODING_FAILED', serverName },
  );
}

/**
 * Acquires a 2D drawing context or fails with an actionable error.
 *
 * @param canvas - Raster canvas to draw on.
 * @param serverName - Server label used in the error message.
 * @returns A mutable 2D context.
 * @throws `RemoteServerError` when the context cannot be created.
 */
function getRasterContext(canvas: RasterCanvas, serverName: string): RasterContext {
  const context = canvas.getContext('2d') as RasterContext | null;
  if (!context) {
    throw new RemoteServerError(`${serverName} upload could not acquire a 2D canvas context.`, {
      code: 'ENCODING_FAILED',
      serverName,
    });
  }
  return context;
}

/**
 * Encodes the current canvas contents with the requested MIME type.
 *
 * @param canvas - Raster canvas holding the page pixels.
 * @param mime - Requested output MIME type.
 * @param quality - Encoder quality in the `0..1` range.
 * @param serverName - Server label used in the error message.
 * @returns The encoded blob; its `type` reports what the runtime actually produced.
 * @throws `RemoteServerError` when encoding fails.
 */
async function encodeCanvas(
  canvas: RasterCanvas,
  mime: string,
  quality: number,
  serverName: string,
): Promise<Blob> {
  try {
    if (typeof (canvas as OffscreenCanvas).convertToBlob === 'function') {
      return await (canvas as OffscreenCanvas).convertToBlob({ type: mime, quality });
    }
    return await new Promise<Blob>((resolve, reject) => {
      (canvas as HTMLCanvasElement).toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Canvas encoder returned no data.'));
        },
        mime,
        quality,
      );
    });
  } catch (error) {
    throw new RemoteServerError(`${serverName} failed to encode the page as ${mime}.`, {
      code: 'ENCODING_FAILED',
      serverName,
      cause: error,
    });
  }
}
