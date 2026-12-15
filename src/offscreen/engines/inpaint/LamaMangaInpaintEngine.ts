import type { Point2D } from './BaseInpaintEngine';
import { LamaBaseInpaintEngine } from './LamaBaseInpaintEngine';
import { planLamaPatches } from './lamaPatchPlanner';

/** Stroke expansion applied to text polygon masks to swallow character anti-aliasing edges. */
const LAMA_MASK_STROKE_WIDTH = 4;

/**
 * Tier 4 Inpainting Engine: LaMa Manga.
 * High-Speed 1:1 Localized Dynamic Patch Inpainting Engine.
 * Direct TypeScript port of XianScan's `inpaint_patch_mode` (Fastest · Recommended strategy).
 *
 * Uses the dynamic-axes LaMa ONNX model (ogkalu/lama-manga-onnx-dynamic).
 * Instead of computing full-page convolutions across 2.3M pixels or squishing large
 * clusters down to 512x512, it crops tight 1:1 native resolution patches around each
 * speech bubble (e.g. 192x256), snaps dimensions to 64px boundaries to prevent GPU
 * shader recompilations, and executes localized neural inpainting. This delivers
 * sub-second execution speeds with 100% native resolution sharpness and zero blur.
 */
export class LamaMangaInpaintEngine extends LamaBaseInpaintEngine {
  /**
   * Returns the unique model identifier for registry lookup.
   *
   * @returns The model registry key 'lama-manga'.
   */
  protected getModelId(): string {
    return 'lama-manga';
  }

  /**
   * Returns the local filesystem path to the dynamic manga LaMa ONNX binary (used in Node.js test environment).
   *
   * @returns Relative path to the dynamic manga LaMa ONNX binary.
   */
  protected getModelPath(): string {
    return 'src/test/models/lama/lama-manga-dynamic.onnx';
  }

  /**
   * Denormalizes model float output in [0.0, 1.0] back to [0, 255] RGB range.
   *
   * @param value - Model output pixel float in [0.0, 1.0].
   * @returns Scaled pixel value in [0, 255].
   */
  protected denormalizeImagePixel(value: number): number {
    return value * 255.0;
  }

  /**
   * Erases all text from the page using XianScan's localized 1:1 dynamic patch mode.
   *
   * @param imageBuffer - Raw ArrayBuffer of the source image.
   * @param polygons - Array of polygon vertex arrays defining text regions to erase.
   * @param strokeMaskCanvas - Optional pre-rendered stroke mask canvas.
   * @returns A promise resolving to the clean inpainted image as an ArrayBuffer.
   */
  async inpaint(
    imageBuffer: ArrayBuffer,
    polygons: Point2D[][],
    strokeMaskCanvas?: any
  ): Promise<ArrayBuffer> {
    if (!this.session) {
      throw new Error('[LamaMangaInpaintEngine] Model not initialized');
    }

    if ((!polygons || polygons.length === 0) && !strokeMaskCanvas) {
      return imageBuffer;
    }

    // 1. Prepare base image canvas at native resolution
    const rawCanvas = await this.platform.canvas.prepareCanvas(imageBuffer);
    const width = rawCanvas.width;
    const height = rawCanvas.height;

    const finalCanvas = await this.createCanvas(width, height);
    const finalCtx = finalCanvas.getContext('2d', { willReadFrequently: true });
    try {
      finalCtx.drawImage(rawCanvas, 0, 0);
    } catch {
      const rawCtx = rawCanvas.getContext?.('2d', { willReadFrequently: true }) || rawCanvas.ctx;
      const rawImgData = rawCtx.getImageData(0, 0, width, height);
      const nativeImgData = finalCtx.createImageData(width, height);
      nativeImgData.data.set(rawImgData.data);
      finalCtx.putImageData(nativeImgData, 0, 0);
    }

    // 2. Plan localized patches: group text lines that belong to the same bubble, clamp each padded
    // crop to the image, and snap model dimensions to the shared bucket size.
    const hasTextPolygons = Boolean(polygons && polygons.length > 0);
    const patches = planLamaPatches(polygons ?? [], width, height);

    // If strokeMaskCanvas was provided without polygons, fallback to whole image
    if (!hasTextPolygons && strokeMaskCanvas) {
      patches.push(...planLamaPatches([wholeImagePolygon(width, height)], width, height));
    }

    const startTime = performance.now();
    console.log(`[LamaMangaInpaintEngine] Starting localized patch inpainting for ${patches.length} bubble components using ${this.activeProvider}.`);

    // Scratch canvases and typed arrays are allocated once per inpaint call and resized dynamically to avoid churn.
    const imageScratch = await this.createCanvas(1, 1);
    const maskScratch = await this.createCanvas(1, 1);
    const outputScratch = await this.createCanvas(1, 1);
    let scratchWidth = 1;
    let scratchHeight = 1;
    let scratchImgFloat: Float32Array | null = null;
    let scratchMaskFloat: Float32Array | null = null;
    let scratchFloatPx = 0;

    try {
      // 3. Process each speech bubble component independently at 1:1 native resolution
      for (const patch of patches) {
        const { x: x0, y: y0, w: pw, h: ph, snapW, snapH } = patch;
        const x1 = x0 + pw;
        const y1 = y0 + ph;

        if (snapW > scratchWidth || snapH > scratchHeight) {
          scratchWidth = Math.max(scratchWidth, snapW);
          scratchHeight = Math.max(scratchHeight, snapH);
          for (const canvas of [imageScratch, maskScratch, outputScratch]) {
            canvas.width = scratchWidth;
            canvas.height = scratchHeight;
          }
        }

        const patchCtx = imageScratch.getContext('2d', { willReadFrequently: true });
        const maskCtx = maskScratch.getContext('2d', { willReadFrequently: true });
        const outCtx = outputScratch.getContext('2d', { willReadFrequently: true });
        patchCtx.clearRect(0, 0, snapW, snapH);
        maskCtx.clearRect(0, 0, snapW, snapH);
        outCtx.clearRect(0, 0, snapW, snapH);

        // Crop patch image
        patchCtx.drawImage(finalCanvas, x0, y0, pw, ph, 0, 0, pw, ph);

        // Prepare patch mask
        maskCtx.fillStyle = 'black';
        maskCtx.fillRect(0, 0, snapW, snapH);

        if (strokeMaskCanvas) {
          maskCtx.drawImage(strokeMaskCanvas, x0, y0, pw, ph, 0, 0, pw, ph);
        } else {
          maskCtx.fillStyle = 'white';
          maskCtx.strokeStyle = 'white';
          maskCtx.lineWidth = LAMA_MASK_STROKE_WIDTH;
          maskCtx.lineJoin = 'round';
          maskCtx.lineCap = 'round';

          for (const poly of polygons) {
            if (!poly || poly.length < 3) continue;
            let pMinX = Infinity, pMinY = Infinity, pMaxX = -Infinity, pMaxY = -Infinity;
            for (const pt of poly) {
              if (pt.x < pMinX) pMinX = pt.x;
              if (pt.x > pMaxX) pMaxX = pt.x;
              if (pt.y < pMinY) pMinY = pt.y;
              if (pt.y > pMaxY) pMaxY = pt.y;
            }
            // Skip polygons outside this patch
            if (pMaxX < x0 || pMinX > x1 || pMaxY < y0 || pMinY > y1) continue;

            maskCtx.beginPath();
            maskCtx.moveTo(poly[0].x - x0, poly[0].y - y0);
            for (let k = 1; k < poly.length; k++) {
              maskCtx.lineTo(poly[k].x - x0, poly[k].y - y0);
            }
            maskCtx.closePath();
            maskCtx.fill();
            maskCtx.stroke();
          }
        }

        const totalPx = snapW * snapH;
        const imgData = patchCtx.getImageData(0, 0, snapW, snapH).data;
        const maskData = maskCtx.getImageData(0, 0, snapW, snapH).data;

        if (!scratchImgFloat || !scratchMaskFloat || scratchFloatPx !== totalPx) {
          scratchImgFloat = new Float32Array(1 * 3 * totalPx);
          scratchMaskFloat = new Float32Array(1 * 1 * totalPx);
          scratchFloatPx = totalPx;
        }

        const imgFloat = scratchImgFloat;
        const maskFloat = scratchMaskFloat;

        for (let p = 0; p < totalPx; p++) {
          const off = p * 4;
          const m = maskData[off] >= 127 ? 1.0 : 0.0;
          maskFloat[p] = m;
          imgFloat[0 * totalPx + p] = this.normalizeImagePixel(imgData[off]) * (1.0 - m);
          imgFloat[1 * totalPx + p] = this.normalizeImagePixel(imgData[off + 1]) * (1.0 - m);
          imgFloat[2 * totalPx + p] = this.normalizeImagePixel(imgData[off + 2]) * (1.0 - m);
        }

        const imageTensor = new this.ort.Tensor('float32', imgFloat, [1, 3, snapH, snapW]);
        const maskTensor = new this.ort.Tensor('float32', maskFloat, [1, 1, snapH, snapW]);
        const feeds = { image: imageTensor, mask: maskTensor };

        const outImgData = outCtx.createImageData(snapW, snapH);
        let results: any;
        try {
          results = await this.runPatch(feeds);
          const outName = this.session.outputNames[0];
          const outData = results[outName].data as Float32Array;

          for (let p = 0; p < totalPx; p++) {
            const idx = p * 4;
            outImgData.data[idx] = Math.max(0, Math.min(255, this.denormalizeImagePixel(outData[0 * totalPx + p])));
            outImgData.data[idx + 1] = Math.max(0, Math.min(255, this.denormalizeImagePixel(outData[1 * totalPx + p])));
            outImgData.data[idx + 2] = Math.max(0, Math.min(255, this.denormalizeImagePixel(outData[2 * totalPx + p])));
            outImgData.data[idx + 3] = 255;
          }
        } finally {
          imageTensor.dispose();
          maskTensor.dispose();
          if (results) {
            for (const tensor of Object.values(results) as any[]) {
              if (typeof tensor?.dispose === 'function') tensor.dispose();
            }
          }
        }

        outCtx.putImageData(outImgData, 0, 0);

        // Composite patch back to finalCanvas strictly where mask is active
        const currentPatchData = finalCtx.getImageData(x0, y0, pw, ph);
        const hallucinatedPatchData = outCtx.getImageData(0, 0, pw, ph);
        const localMaskData = maskCtx.getImageData(0, 0, pw, ph);

        for (let p = 0; p < currentPatchData.data.length; p += 4) {
          if (localMaskData.data[p] >= 127) {
            currentPatchData.data[p] = hallucinatedPatchData.data[p];
            currentPatchData.data[p + 1] = hallucinatedPatchData.data[p + 1];
            currentPatchData.data[p + 2] = hallucinatedPatchData.data[p + 2];
          }
        }
        finalCtx.putImageData(currentPatchData, x0, y0);
      }
    } finally {
      // Zero scratch canvas dimensions to immediately release backing graphics memory.
      for (const canvas of [imageScratch, maskScratch, outputScratch]) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }

    const endTime = performance.now();
    console.log(`[LamaMangaInpaintEngine] Localized patch inpainting completed in ${(endTime - startTime).toFixed(2)}ms for ${patches.length} bubbles.`);

    return await this.canvasToArrayBuffer(finalCanvas);
  }
}

/**
 * Builds a rectangle polygon covering the whole source image.
 *
 * Used only for stroke-mask-only inpaint calls, which have no text polygons to bound.
 *
 * @param width - Source image width in pixels.
 * @param height - Source image height in pixels.
 * @returns Four corner points of the full image in clockwise order.
 */
function wholeImagePolygon(width: number, height: number): Point2D[] {
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];
}
