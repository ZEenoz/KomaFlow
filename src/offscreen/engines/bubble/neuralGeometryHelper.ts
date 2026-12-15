import type { BoxRect } from '../../utils/bubbleExpansion';
import { HeuristicBubbleExtractor, type BubbleShapeEvidence } from './HeuristicBubbleExtractor';
import { NeuralBubbleDetector, type DecodedYoloBubble } from './NeuralBubbleDetector';

/** Side length of the square prototype-mask grid emitted by the segmentation model. */
const PROTO_MASK_GRID_SIZE = 256;

/** Erosion radius applied to the prototype mask before tail severing at native resolution. */
const BASE_TAIL_ERODE_RADIUS = 14;

/** Lower bound for the scaled tail-erosion radius so tiny patches still sever cleanly. */
const MIN_TAIL_ERODE_RADIUS = 3;

/**
 * Decodes per-text-box neural bubble shapes from YOLO prototype masks.
 *
 * Each OCR text box is matched to the best enclosing bubble proposal. A matched proposal with a
 * decoded prototype mask has that mask scaled from the model's square grid back onto the native
 * image pixels and is then passed through tail severing; the severed carrier, eroded interior, and
 * mask bounds become the shape evidence used by the shared geometry finalizer. Text boxes without a
 * matching proposal or without a prototype mask keep an `undefined` slot so the tier-blind resolver
 * can lock them to their original OCR bounding box.
 *
 * @param bubbles - YOLO bubble proposals in native source-image pixel coordinates.
 * @param items - Decoded YOLO detections aligned 1:1 with `bubbles`, carrying optional prototype masks.
 * @param textBoxes - OCR text boxes to align neural shapes against, in native pixel coordinates.
 * @param imgW - Source image width in pixels.
 * @param imgH - Source image height in pixels.
 * @returns One shape evidence entry per text box, or `undefined` when no prototype mask applies.
 */
export function buildNeuralBubbleShapes(
  bubbles: BoxRect[],
  items: DecodedYoloBubble[],
  textBoxes: BoxRect[],
  imgW: number,
  imgH: number,
): (BubbleShapeEvidence | undefined)[] {
  const shapes: (BubbleShapeEvidence | undefined)[] = new Array(textBoxes.length).fill(undefined);

  for (let i = 0; i < textBoxes.length; i++) {
    const textBox = textBoxes[i];
    const matchedIdx = NeuralBubbleDetector.matchBubbleIndex(textBox, bubbles);
    if (matchedIdx === -1) continue;

    const item = items[matchedIdx];
    if (!item || !item.protoMask) continue;

    const { mask, pw, ph, px1, py1 } = item.protoMask;
    const minX = Math.round(px1 * (imgW / PROTO_MASK_GRID_SIZE));
    const minY = Math.round(py1 * (imgH / PROTO_MASK_GRID_SIZE));
    const origPatchW = Math.max(1, Math.round(pw * (imgW / PROTO_MASK_GRID_SIZE)));
    const origPatchH = Math.max(1, Math.round(ph * (imgH / PROTO_MASK_GRID_SIZE)));

    const scaleX = pw / origPatchW;
    const scaleY = ph / origPatchH;

    const textCenterX = Math.max(0, Math.min(pw - 1, Math.round((textBox.x + textBox.w / 2 - minX) * scaleX)));
    const textCenterY = Math.max(0, Math.min(ph - 1, Math.round((textBox.y + textBox.h / 2 - minY) * scaleY)));

    const avgScale = (scaleX + scaleY) / 2;
    const rErode = Math.max(MIN_TAIL_ERODE_RADIUS, Math.round(BASE_TAIL_ERODE_RADIUS * avgScale));

    const severed = HeuristicBubbleExtractor.severTailOnBinaryMask(
      mask,
      pw,
      ph,
      textCenterX,
      textCenterY,
      rErode,
      origPatchW,
      origPatchH,
      minX,
      minY,
      scaleX,
      scaleY,
      false,
    );

    if (severed) {
      shapes[i] = {
        x: minX,
        y: minY,
        scale: avgScale,
        scaleX,
        scaleY,
        width: pw,
        height: ph,
        interior: mask,
        observedInterior: mask,
        eroded: severed.eroded,
        carrierBox: severed.carrier,
        isSeveredCarrier: true,
      };
    } else {
      shapes[i] = {
        x: minX,
        y: minY,
        scale: avgScale,
        scaleX,
        scaleY,
        width: pw,
        height: ph,
        interior: mask,
        observedInterior: mask,
        eroded: mask,
        carrierBox: bubbles[matchedIdx],
        isSeveredCarrier: false,
      };
    }
  }

  return shapes;
}
