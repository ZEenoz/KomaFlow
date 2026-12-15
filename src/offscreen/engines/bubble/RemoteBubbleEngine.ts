/**
 * Remote GPU speech-bubble adapter.
 *
 * The engine composes the same pure geometry helpers as the local neural engine, so bit-packed
 * prototype masks produce byte-identical carriers, curvature, and contours. Gateways that omit
 * `protoMask` are supported too: their bubble boxes become the proposals and carriers directly.
 */

import type { BoxRect } from '../../utils/bubbleExpansion';
import {
  RemoteServerClient,
  RemoteServerError,
} from '../../services/RemoteServerClient';
import type {
  RemoteBubble,
  RemoteBubbleResult,
  RemoteEndpointConfig,
  RemoteProtoMask,
} from '../../services/RemoteServerClient';
import type { RemotePageSession } from '../../services/RemotePageSession';
import {
  canvasToBlob,
  decodeBase64,
  encodeRemoteUploadBlob,
} from '../../utils/remoteImageEncoding';
import type {
  BubbleDetectionResult,
  BubbleEngineOptions,
  BubbleGeometry,
  IBubbleEngine,
  PrecomputedBubbleDetection,
} from './BaseBubbleEngine';
import { finalizeBubbleGeometry } from './bubbleGeometry';
import type { BubbleShapeEvidence, ImagePatchData } from './HeuristicBubbleExtractor';
import { BUBBLE_MATCH_COVERAGE } from './NeuralBubbleEngine';
import {
  NeuralBubbleDetector,
  type DecodedYoloBubble,
} from './NeuralBubbleDetector';
import { buildNeuralBubbleShapes } from './neuralGeometryHelper';

/** Error code used when a page cannot be encoded for upload. */
const INVALID_IMAGE_CODE = 'INVALID_IMAGE';

/** Error code used when the gateway returns malformed mask data. */
const INVALID_RESPONSE_CODE = 'INVALID_RESPONSE';

/** Server label used before an endpoint nickname is available. */
const DEFAULT_SERVER_LABEL = 'Remote GPU server';

/** Grid size the gateway's prototype masks are normalized to. */
const MASK_GRID_SIZE = 256;

/**
 * Decoded cropped prototype mask in the prototype-grid coordinate space.
 */
export interface UnpackedProtoMask {
  /** Row-major binary mask; one byte per cell, `1` inside the bubble. */
  mask: Uint8Array;
  /** Cropped region width in grid cells. */
  pw: number;
  /** Cropped region height in grid cells. */
  ph: number;
  /** Grid x offset of the cropped region. */
  px1: number;
  /** Grid y offset of the cropped region. */
  py1: number;
}

/**
 * Unpacks an MSB-first bit-packed prototype mask.
 *
 * Bits are read row-major from the tight `gw × gh` crop, most-significant bit first within each
 * byte. The returned grid offsets and dimensions match the local YOLO decoder's
 * `{ mask, pw, ph, px1, py1 }` contract exactly.
 *
 * @param packed - Base64 payload plus its grid crop geometry.
 * @param serverName - Server label used in malformed-payload errors.
 * @returns The decoded binary mask and its grid-space bounds.
 * @throws `RemoteServerError` when the geometry is invalid or the payload is truncated.
 */
export function unpackBitPackedProtoMask(
  packed: RemoteProtoMask,
  serverName: string = DEFAULT_SERVER_LABEL,
): UnpackedProtoMask {
  const { gx, gy, gw, gh, bitsBase64 } = packed;
  const validGeometry =
    Number.isInteger(gx) &&
    Number.isInteger(gy) &&
    Number.isInteger(gw) &&
    Number.isInteger(gh) &&
    gw > 0 &&
    gh > 0;
  if (!validGeometry) {
    throw new RemoteServerError(
      `${serverName} returned an invalid prototype-mask region.`,
      { code: INVALID_RESPONSE_CODE, serverName },
    );
  }

  const bitCount = gw * gh;
  const expectedBytes = Math.ceil(bitCount / 8);
  const payload = decodeBase64(bitsBase64, serverName, 'prototype-mask data');
  if (payload.length < expectedBytes) {
    throw new RemoteServerError(
      `${serverName} returned a truncated prototype mask.`,
      { code: INVALID_RESPONSE_CODE, serverName },
    );
  }

  const mask = new Uint8Array(bitCount);
  for (let index = 0; index < bitCount; index += 1) {
    const byte = payload[index >> 3];
    mask[index] = (byte >> (7 - (index & 7))) & 1;
  }

  return { mask, pw: gw, ph: gh, px1: gx, py1: gy };
}

/**
 * Remote GPU implementation of {@link IBubbleEngine}.
 */
export class RemoteBubbleEngine implements IBubbleEngine {
  /** Endpoint of the remote bubble model. */
  private readonly config: RemoteEndpointConfig;

  /** Optional per-job page cache shared with the other remote vision stages. */
  private readonly session?: RemotePageSession;

  /** Transport used for every bubble request. */
  private readonly client: RemoteServerClient;

  /**
   * Creates a remote bubble adapter.
   *
   * @param config - Endpoint carrying the server URL, API key, and bubble model ID.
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
   * @param _options - Execution options; ignored because inference is remote.
   * @returns A promise that resolves when initialization is complete.
   */
  async init(_options?: BubbleEngineOptions): Promise<void> {
    // Remote inference runs on the gateway; no local model state to prepare.
  }

  /**
   * Detects bubbles and decodes per-text-box shapes through the gateway.
   *
   * @param canvas - Source image canvas used for upload-mode requests.
   * @param textBoxes - Optional OCR boxes to align prototype-mask shapes against.
   * @param _options - Execution options; ignored because inference is remote.
   * @returns Bubble proposals with optional decoded shape evidence; never null.
   * @throws `RemoteServerError` on transport, HTTP, protocol, or payload failure.
   */
  async detect(
    canvas: OffscreenCanvas | HTMLCanvasElement,
    textBoxes?: BoxRect[],
    _options?: BubbleEngineOptions,
  ): Promise<BubbleDetectionResult | null> {
    const detection = await this.runRemoteDetection(canvas, undefined);
    const shapes =
      textBoxes && textBoxes.length > 0
        ? buildNeuralBubbleShapes(
            detection.bubbles,
            detection.items,
            textBoxes,
            canvas.width,
            canvas.height,
          )
        : undefined;

    return shapes
      ? { bubbles: detection.bubbles, scores: detection.scores, shapes }
      : { bubbles: detection.bubbles, scores: detection.scores };
  }

  /**
   * Builds the full remote-tier geometry for the layout resolver.
   *
   * Prototype masks go through {@link buildNeuralBubbleShapes} and
   * {@link finalizeBubbleGeometry}. Box-only servers produce box carriers with no shape evidence,
   * so curvature falls back to the tier-blind default instead of failing.
   *
   * @param canvas - Source image canvas used for upload-mode requests.
   * @param image - Original image dimensions for geometry finalization.
   * @param textBoxes - OCR text boxes to align geometry against.
   * @param _options - Execution options; ignored because inference is remote.
   * @param precomputed - Optional pre-decoded bubbles from visual harnesses; skips the HTTP call.
   * @returns Remote-tier geometry; never null.
   * @throws `RemoteServerError` on transport, HTTP, protocol, or payload failure.
   */
  async acquireGeometry(
    canvas: OffscreenCanvas | HTMLCanvasElement | null,
    image: ImagePatchData,
    textBoxes: BoxRect[],
    _options?: BubbleEngineOptions,
    precomputed?: PrecomputedBubbleDetection,
  ): Promise<BubbleGeometry | null> {
    const detection = precomputed
      ? {
          bubbles: precomputed.bubbles,
          items: [] as DecodedYoloBubble[],
          scores: [] as number[],
          shapes: precomputed.shapes,
        }
      : await this.runRemoteDetection(canvas, image);

    const shapes =
      detection.shapes ??
      buildNeuralBubbleShapes(
        detection.bubbles,
        detection.items,
        textBoxes,
        image.width,
        image.height,
      );
    const proposals = textBoxes.map((box) =>
      NeuralBubbleDetector.matchBubble(box, detection.bubbles, BUBBLE_MATCH_COVERAGE),
    );
    const carriers = textBoxes.map((_, index) => {
      const proposal = proposals[index];
      if (!proposal) return null;
      return shapes[index]?.carrierBox ?? proposal;
    });
    const { curvatures, contours } = finalizeBubbleGeometry(textBoxes, carriers, shapes);

    return {
      tier: 'neural',
      pageWidth: image.width,
      carriers,
      proposals,
      shapes,
      curvatures,
      contours,
    };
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
   * @param _options - Execution options; ignored because inference is remote.
   * @returns Always true.
   */
  async isProviderCurrent(_options?: BubbleEngineOptions): Promise<boolean> {
    return true;
  }

  /**
   * Runs one bubble request and decodes its prototype masks.
   *
   * @param canvas - Source canvas for upload-mode requests when no page session exists.
   * @param image - Image dimensions for upload fallback; omitted by {@link detect}.
   * @returns Bubble boxes, decoded items, and confidence scores.
   * @throws `RemoteServerError` on transport, HTTP, protocol, or payload failure.
   */
  private async runRemoteDetection(
    canvas: OffscreenCanvas | HTMLCanvasElement | null,
    image: ImagePatchData | undefined,
  ): Promise<{
    bubbles: BoxRect[];
    items: DecodedYoloBubble[];
    scores: number[];
    shapes?: (BubbleShapeEvidence | undefined)[];
  }> {
    const imageId = this.session?.getImageId(this.config.serverId);
    const result: RemoteBubbleResult = imageId && this.session
      ? await this.session.withCachedImageRetry(this.config.serverId, (activeImageId) =>
          this.client.runBubble(this.config, { imageId: activeImageId }),
        )
      : await this.client.runBubble(this.config, {
          image: await this.resolvePageBlob(canvas, image),
          cacheImage: this.session?.shouldCacheImage(this.config.serverId) ?? false,
        });

    if (result.imageId) {
      this.session?.setImageId(this.config.serverId, result.imageId);
    }

    this.assertMaskGridSize(result);
    const bubbles = result.bubbles.map(toBoxRect);
    const items = result.bubbles.map((bubble, index) =>
      toDecodedItem(bubble, bubbles[index], this.config.serverName),
    );
    return {
      bubbles,
      items,
      scores: result.bubbles.map((bubble) => bubble.score),
    };
  }

  /**
   * Rejects prototype masks that were normalized to a different grid than the decoder assumes.
   *
   * Box-only responses do not carry masks, so they are exempt: their coordinates are already in
   * source pixels and no grid mapping happens.
   *
   * @param result - Bubble response about to be decoded.
   * @throws `RemoteServerError` with code `INVALID_RESPONSE` when a masked response omits
   *   `maskGridSize`, or when any response reports a grid other than 256.
   */
  private assertMaskGridSize(result: RemoteBubbleResult): void {
    const hasProtoMask = result.bubbles.some((bubble) => bubble.protoMask);
    // A box-only response may omit the field; an explicit value must still be the decoder's grid.
    if (!hasProtoMask && result.maskGridSize === undefined) return;
    if (result.maskGridSize === MASK_GRID_SIZE) return;

    throw new RemoteServerError(
      `${this.config.serverName} returned maskGridSize ` +
        `${result.maskGridSize ?? 'missing'}; expected ${MASK_GRID_SIZE}.`,
      { code: INVALID_RESPONSE_CODE, serverName: this.config.serverName },
    );
  }

  /**
   * Resolves the encoded page bytes for an upload-mode request.
   *
   * @param canvas - Source canvas used when the page session is absent.
   * @param _image - Image dimensions; reserved for future in-memory page sources.
   * @returns The compressed page blob.
   * @throws `RemoteServerError` when the page cannot be encoded for upload.
   */
  private async resolvePageBlob(
    canvas: OffscreenCanvas | HTMLCanvasElement | null,
    _image: ImagePatchData | undefined,
  ): Promise<Blob> {
    if (this.session) return this.session.getUploadBlob(this.config.serverId);

    if (!canvas) {
      throw new RemoteServerError(
        `${this.config.serverName} bubble detection needs a page canvas or a page session.`,
        { code: INVALID_IMAGE_CODE, serverName: this.config.serverName },
      );
    }

    const source = await canvasToBlob(
      canvas,
      this.config.serverName,
      'encode the page for bubble detection',
    );
    return encodeRemoteUploadBlob(source, canvas.width, canvas.height, {
      serverName: this.config.serverName,
    });
  }
}

/**
 * Converts one remote bubble into a pipeline box.
 *
 * @param bubble - Bubble returned by the gateway.
 * @returns A plain box in source-image pixels.
 */
function toBoxRect(bubble: RemoteBubble): BoxRect {
  return { x: bubble.x, y: bubble.y, w: bubble.w, h: bubble.h };
}

/**
 * Converts one remote bubble into the decoded-item shape consumed by the geometry helper.
 *
 * @param bubble - Bubble returned by the gateway.
 * @param box - Matching pipeline box.
 * @param serverName - Server label used in malformed-mask errors.
 * @returns A decoded item with an optional unpacked prototype mask.
 */
function toDecodedItem(
  bubble: RemoteBubble,
  box: BoxRect,
  serverName: string,
): DecodedYoloBubble {
  return {
    box,
    score: bubble.score,
    rawBox: {
      cx: bubble.x + bubble.w / 2,
      cy: bubble.y + bubble.h / 2,
      w: bubble.w,
      h: bubble.h,
    },
    protoMask: bubble.protoMask
      ? unpackBitPackedProtoMask(bubble.protoMask, serverName)
      : undefined,
  };
}
