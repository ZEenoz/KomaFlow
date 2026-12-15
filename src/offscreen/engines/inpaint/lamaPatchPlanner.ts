import type { Point2D } from './BaseInpaintEngine';

/** Default padding added around each merged text component before cropping a patch. */
const DEFAULT_PATCH_PADDING = 24;

/** Default dimension bucket; model inputs are snapped to a multiple of this value. */
const DEFAULT_DIMENSION_BUCKET = 64;

/** Patches narrower or shorter than this are degenerate and are not worth a model call. */
const MIN_PATCH_EDGE = 8;

/** Axis-aligned bounds of one text polygon in source-image pixels. */
interface PolygonBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** One native-resolution patch crop with its bucket-snapped model input size. */
export interface PlannedInpaintPatch {
  /** Left edge of the crop in source-image pixels, clamped to `[0, imgW)`. */
  x: number;
  /** Top edge of the crop in source-image pixels, clamped to `[0, imgH)`. */
  y: number;
  /** Native crop width in pixels before bucket snapping. */
  w: number;
  /** Native crop height in pixels before bucket snapping. */
  h: number;
  /** Model input width after snapping up to a whole bucket, minimum one bucket. */
  snapW: number;
  /** Model input height after snapping up to a whole bucket, minimum one bucket. */
  snapH: number;
}

/**
 * Plans localized LaMa inpaint patches from text polygons.
 *
 * Polygons are reduced to axis-aligned bounds, then components whose padded bounds overlap are
 * merged transitively so one bubble is never split across model calls. Each merged component is
 * cropped with `pad` pixels of context, clamped to the image, and its dimensions are snapped up to
 * whole `bucket` multiples. This keeps model inputs at native resolution while avoiding the GPU
 * shader recompilation pauses caused by constantly changing tensor shapes.
 *
 * @param polygons - Text polygons in source-image pixel coordinates; empty or degenerate polygons
 *   are dropped.
 * @param imgW - Source image width in pixels.
 * @param imgH - Source image height in pixels.
 * @param pad - Context padding around each merged component in pixels; defaults to 24.
 * @param bucket - Dimension bucket for model input snapping in pixels; defaults to 64.
 * @returns Valid patch crops in merged component order; patches below the minimum edge are omitted.
 */
export function planLamaPatches(
  polygons: Point2D[][],
  imgW: number,
  imgH: number,
  pad: number = DEFAULT_PATCH_PADDING,
  bucket: number = DEFAULT_DIMENSION_BUCKET,
): PlannedInpaintPatch[] {
  const boxes = mergeNearbyBounds(polygons.map(polygonBounds), pad);
  const patches: PlannedInpaintPatch[] = [];

  for (const box of boxes) {
    const x = Math.max(0, Math.floor(box.minX - pad));
    const y = Math.max(0, Math.floor(box.minY - pad));
    const right = Math.min(imgW, Math.ceil(box.maxX + pad));
    const bottom = Math.min(imgH, Math.ceil(box.maxY + pad));

    const w = right - x;
    const h = bottom - y;
    if (w < MIN_PATCH_EDGE || h < MIN_PATCH_EDGE) continue;

    patches.push({
      x,
      y,
      w,
      h,
      snapW: snapToBucket(w, bucket),
      snapH: snapToBucket(h, bucket),
    });
  }

  return patches;
}

/**
 * Computes the axis-aligned bounds of one polygon.
 *
 * @param polygon - Polygon vertices in source-image pixels.
 * @returns The polygon bounds; an empty polygon yields inverted infinities so it never merges.
 */
function polygonBounds(polygon: Point2D[]): PolygonBounds {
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

  return { minX, minY, maxX, maxY };
}

/**
 * Merges polygon bounds that come within `pad` pixels of each other.
 *
 * Merging repeats until no pair overlaps, so a chain of nearby lines that form one speech bubble
 * collapses into a single patch regardless of polygon input order.
 *
 * @param boxes - Polygon bounds in source-image pixels.
 * @param pad - Proximity threshold in pixels.
 * @returns Transitively merged bounds.
 */
function mergeNearbyBounds(boxes: PolygonBounds[], pad: number): PolygonBounds[] {
  const merged = boxes.slice();
  let changed = true;

  while (changed) {
    changed = false;
    for (let i = 0; i < merged.length; i++) {
      for (let j = i + 1; j < merged.length; j++) {
        const a = merged[i];
        const b = merged[j];
        const intersects = !(
          a.maxX + pad < b.minX - pad ||
          a.minX - pad > b.maxX + pad ||
          a.maxY + pad < b.minY - pad ||
          a.minY - pad > b.maxY + pad
        );

        if (intersects) {
          merged[i] = {
            minX: Math.min(a.minX, b.minX),
            minY: Math.min(a.minY, b.minY),
            maxX: Math.max(a.maxX, b.maxX),
            maxY: Math.max(a.maxY, b.maxY),
          };
          merged.splice(j, 1);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }

  return merged;
}

/**
 * Rounds a dimension up to a whole bucket, with one bucket as the floor.
 *
 * @param value - Native dimension in pixels.
 * @param bucket - Bucket size in pixels.
 * @returns A positive multiple of `bucket`.
 */
function snapToBucket(value: number, bucket: number): number {
  return Math.max(bucket, Math.ceil(value / bucket) * bucket);
}
