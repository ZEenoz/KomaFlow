/**
 * Remote GPU inpainting adapter.
 *
 * Cached pages use the server's polygon endpoint, while mixed local-OCR jobs crop the same
 * 64px-bucketed patches as the local LaMa engine and send them to the patch endpoint. Returned
 * crops are composited at their absolute source coordinates.
 */

import {
  RemoteServerClient,
  RemoteServerError,
} from '../../services/RemoteServerClient';
import type {
  RemoteEndpointConfig,
  RemoteInpaintPatch,
  RemoteInpaintRequestPatch,
  RemotePoint,
} from '../../services/RemoteServerClient';
import type { RemotePageSession } from '../../services/RemotePageSession';
import {
  canvasToBlob,
  compositeInpaintPatches,
  decodeBase64,
  encodeRemoteUploadBlob,
} from '../../utils/remoteImageEncoding';
import type { RemoteInpaintSourceRegion } from '../../utils/remoteImageEncoding';
import type { IInpaintEngine, Point2D } from './BaseInpaintEngine';
import { planLamaPatches, type PlannedInpaintPatch } from './lamaPatchPlanner';

/** Error code used when the source page cannot be decoded. */
const INVALID_IMAGE_CODE = 'INVALID_IMAGE';

/** MIME type requested for Studio brush-mask results. */
const MASK_RESPONSE_FORMAT = 'png';

/** Canvas implementations available to the offscreen runtime and jsdom-based tests. */
type RasterCanvas = OffscreenCanvas | HTMLCanvasElement;

/** 2D context shared by OffscreenCanvas and HTMLCanvasElement. */
type RasterContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/**
 * Capability surface for engines that can clean one arbitrary Studio brush crop.
 *
 * Declared separately so managers can test for the method without `instanceof` downcasting.
 */
export interface IMaskPatchInpaintCapability {
  /**
   * Cleans one image patch using a grayscale brush mask.
   *
   * @param imagePatch - Encoded crop containing the pixels to clean.
   * @param maskPatch - Grayscale mask where white marks pixels to erase.
   * @returns Raw cleaned image bytes.
   */
  inpaintMaskPatch(imagePatch: Blob, maskPatch: Blob): Promise<ArrayBuffer>;
}

/**
 * Narrows an engine to {@link IMaskPatchInpaintCapability} without concrete-class checks.
 *
 * @param engine - Candidate inpaint engine.
 * @returns True when the engine exposes `inpaintMaskPatch`.
 */
export function hasMaskPatchCapability(
  engine: unknown,
): engine is IMaskPatchInpaintCapability {
  return (
    typeof engine === 'object' &&
    engine !== null &&
    typeof (engine as { inpaintMaskPatch?: unknown }).inpaintMaskPatch === 'function'
  );
}

/**
 * Remote GPU implementation of {@link IInpaintEngine} and
 * {@link IMaskPatchInpaintCapability}.
 */
export class RemoteInpaintEngine implements IInpaintEngine, IMaskPatchInpaintCapability {
  /** Endpoint of the remote inpaint model. */
  private readonly config: RemoteEndpointConfig;

  /** Optional per-job page cache shared with the other remote vision stages. */
  private readonly session?: RemotePageSession;

  /** Transport used for every inpaint request. */
  private readonly client: RemoteServerClient;

  /**
   * Creates a remote inpaint adapter.
   *
   * @param config - Endpoint carrying the server URL, API key, and inpaint model ID.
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
   * Erases text from the page or from locally cropped 64px-bucket patches.
   *
   * An empty polygon list is a no-op: no HTTP request is made and the source buffer is returned.
   * When a session-cached `imageId` exists the server inpaints the whole page; otherwise the
   * source is cropped into planned patches and sent to `/api/v1/inpaint/patches`.
   *
   * @param imageBuffer - Raw source image bytes.
   * @param maskPolygons - Text polygons in source-image pixel coordinates.
   * @param _strokeMaskCanvas - Unused; Studio brush strokes use {@link inpaintMaskPatch}.
   * @returns Cleaned image bytes.
   * @throws `RemoteServerError` on transport, HTTP, protocol, or payload failure.
   */
  async inpaint(
    imageBuffer: ArrayBuffer,
    maskPolygons: Point2D[][],
    _strokeMaskCanvas?: unknown,
  ): Promise<ArrayBuffer> {
    if (!maskPolygons || maskPolygons.length === 0) return imageBuffer;

    const imageId = this.session?.getImageId(this.config.serverId);
    if (imageId && this.session) {
      const result = await this.session.withCachedImageRetry(
        this.config.serverId,
        (activeImageId) =>
          this.client.runInpaintCached(this.config, {
            imageId: activeImageId,
            polygons: maskPolygons,
          }),
      );
      this.assertPatchesReturned(result.patches, maskPolygons.length);
      return await compositeInpaintPatches(imageBuffer, result.patches);
    }

    const plan = await this.buildPatchRequests(imageBuffer, maskPolygons);
    if (plan.requests.length === 0) return imageBuffer;

    const result = await this.client.runInpaintPatches(this.config, {
      patches: plan.requests,
    });
    this.assertPatchesReturned(result.patches, maskPolygons.length);
    return await compositeInpaintPatches(
      imageBuffer,
      result.patches,
      plan.sourceRegions,
    );
  }

  /**
   * Cleans one Studio crop through the gateway's brush-mask endpoint.
   *
   * @param imagePatch - Encoded crop containing the pixels to clean.
   * @param maskPatch - Grayscale mask where white marks pixels to erase.
   * @returns Raw cleaned image bytes.
   * @throws `RemoteServerError` on transport, HTTP, protocol, or payload failure.
   */
  async inpaintMaskPatch(imagePatch: Blob, maskPatch: Blob): Promise<ArrayBuffer> {
    const result = await this.client.runInpaintMask(this.config, {
      image: imagePatch,
      mask: maskPatch,
      responseFormat: MASK_RESPONSE_FORMAT,
    });
    return decodeBase64(result.dataBase64, this.config.serverName, 'mask image data').buffer;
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
   * Crops and encodes every planned patch for the patch-only endpoint.
   *
   * @param imageBuffer - Raw source image bytes.
   * @param polygons - Text polygons in source-image coordinates.
   * @returns Patch crops with patch-local polygons plus their true non-padded source regions.
   * @throws `RemoteServerError` when the source cannot be decoded or a crop encoded.
   */
  private async buildPatchRequests(
    imageBuffer: ArrayBuffer,
    polygons: Point2D[][],
  ): Promise<{
    requests: RemoteInpaintRequestPatch[];
    sourceRegions: RemoteInpaintSourceRegion[];
  }> {
    const bitmap = await decodeImageBitmap(imageBuffer, this.config.serverName);
    try {
      const planned = planLamaPatches(polygons, bitmap.width, bitmap.height);
      const requests: RemoteInpaintRequestPatch[] = [];
      const sourceRegions: RemoteInpaintSourceRegion[] = [];
      for (const patch of planned) {
        requests.push(await this.cropPatch(bitmap, patch, polygons));
        sourceRegions.push({ x: patch.x, y: patch.y, w: patch.w, h: patch.h });
      }
      return { requests, sourceRegions };
    } finally {
      bitmap.close();
    }
  }

  /**
   * Rejects an inpaint response that erased nothing for a page with text masks.
   *
   * An empty patch list is never a successful cleaned page: treating it as one silently delivers
   * the untouched source artwork while reporting a successful remote stage.
   *
   * @param patches - Patches returned by the gateway.
   * @param polygonCount - Number of text polygons the server was asked to erase.
   * @throws `RemoteServerError` with code `INVALID_RESPONSE` when no patches were returned.
   */
  private assertPatchesReturned(
    patches: readonly RemoteInpaintPatch[],
    polygonCount: number,
  ): void {
    if (patches.length > 0) return;
    throw new RemoteServerError(
      `${this.config.serverName} returned no inpaint patches for ${polygonCount} text polygon(s).`,
      { code: 'INVALID_RESPONSE', serverName: this.config.serverName },
    );
  }

  /**
   * Crops one planned patch and translates its polygons into patch-local coordinates.
   *
   * @param bitmap - Decoded source page.
   * @param patch - Planned native crop with bucket-snapped model dimensions.
   * @param polygons - Text polygons in source-image coordinates.
   * @returns One multipart patch request part.
   * @throws `RemoteServerError` when the crop cannot be encoded.
   */
  private async cropPatch(
    bitmap: ImageBitmap,
    patch: PlannedInpaintPatch,
    polygons: Point2D[][],
  ): Promise<RemoteInpaintRequestPatch> {
    const canvas = createRasterCanvas(patch.snapW, patch.snapH, this.config.serverName);
    const context = getRasterContext(canvas, this.config.serverName);
    context.clearRect(0, 0, patch.snapW, patch.snapH);
    context.drawImage(
      bitmap,
      patch.x,
      patch.y,
      patch.w,
      patch.h,
      0,
      0,
      patch.w,
      patch.h,
    );

    const source = await canvasToBlob(
      canvas,
      this.config.serverName,
      'encode an inpaint patch',
    );
    const image = await encodeRemoteUploadBlob(source, patch.snapW, patch.snapH, {
      serverName: this.config.serverName,
    });
    return {
      x: patch.x,
      y: patch.y,
      w: patch.snapW,
      h: patch.snapH,
      polygons: toPatchLocalPolygons(polygons, patch),
      image,
    };
  }
}

/**
 * Decodes source bytes into a bitmap.
 *
 * @param imageBuffer - Raw source image bytes.
 * @param serverName - Server nickname used in decoding errors.
 * @returns The decoded bitmap, owned by the caller.
 * @throws `RemoteServerError` when bitmap decoding is unavailable or fails.
 */
async function decodeImageBitmap(
  imageBuffer: ArrayBuffer,
  serverName: string,
): Promise<ImageBitmap> {
  if (typeof createImageBitmap !== 'function') {
    throw new RemoteServerError(
      `${serverName} inpaint cannot decode images in this runtime.`,
      { code: INVALID_IMAGE_CODE, serverName },
    );
  }

  try {
    return await createImageBitmap(new Blob([imageBuffer]));
  } catch (error) {
    throw new RemoteServerError(`${serverName} could not decode the page for inpaint.`, {
      code: INVALID_IMAGE_CODE,
      serverName,
      cause: error,
    });
  }
}

/**
 * Creates a canvas that can rasterize a patch in the current runtime.
 *
 * @param width - Canvas width in pixels.
 * @param height - Canvas height in pixels.
 * @param serverName - Server nickname used in errors.
 * @returns An OffscreenCanvas when available, otherwise a DOM canvas.
 * @throws `RemoteServerError` when no canvas implementation exists.
 */
function createRasterCanvas(
  width: number,
  height: number,
  serverName: string,
): RasterCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new RemoteServerError(`${serverName} inpaint needs a canvas to crop patches.`, {
    code: 'ENCODING_FAILED',
    serverName,
  });
}

/**
 * Acquires a 2D drawing context or fails with an actionable error.
 *
 * @param canvas - Raster canvas to draw on.
 * @param serverName - Server nickname used in errors.
 * @returns A mutable 2D context.
 * @throws `RemoteServerError` when the context cannot be created.
 */
function getRasterContext(canvas: RasterCanvas, serverName: string): RasterContext {
  const context = canvas.getContext('2d') as RasterContext | null;
  if (!context) {
    throw new RemoteServerError(`${serverName} inpaint could not acquire a 2D canvas context.`, {
      code: 'ENCODING_FAILED',
      serverName,
    });
  }
  return context;
}

/**
 * Translates source polygons into one patch's local coordinate space.
 *
 * Polygons that do not intersect the patch are omitted, matching the local LaMa mask builder.
 *
 * @param polygons - Text polygons in source-image coordinates.
 * @param patch - Planned patch crop.
 * @returns Polygons translated by `-patch.x` and `-patch.y`.
 */
function toPatchLocalPolygons(
  polygons: Point2D[][],
  patch: PlannedInpaintPatch,
): RemotePoint[][] {
  const right = patch.x + patch.w;
  const bottom = patch.y + patch.h;
  const local: RemotePoint[][] = [];

  for (const polygon of polygons) {
    if (polygon.length === 0) continue;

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

    if (maxX < patch.x || minX > right || maxY < patch.y || minY > bottom) continue;
    local.push(polygon.map((point) => ({ x: point.x - patch.x, y: point.y - patch.y })));
  }

  return local;
}
