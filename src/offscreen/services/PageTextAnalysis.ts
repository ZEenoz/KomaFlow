/**
 * Shared analysis prefix: OCR, balloon ownership, and region geometry.
 *
 * The reader and Studio run different *subsets* of the page pipeline (the reader translates,
 * inpaints and bakes; Studio re-OCRs a crop and returns editable objects), but they share the same
 * first four steps, in the same order:
 *
 *   prepare lines and merge (OCR stage, with ownership gating)  →  project region geometry
 *
 * That ordering is not a policy knob: ownership must be resolved on raw lines inside the OCR stage,
 * and regions only exist afterwards. Keeping it in one place means a change to the ordering reaches
 * both callers, instead of one of them silently drifting back to merged-box association.
 *
 * Layout solving is deliberately NOT part of this helper: the reader gates each frame through a
 * real font fit while Studio resolves frames without one, so the accept rule belongs to the caller.
 */
import type { BubbleGeometry } from '../engines/bubble/BaseBubbleEngine';
import type { OcrResult } from '../engines/ocr/BaseOcrEngine';
import type { InitializationLifecycleCallback } from './OcrManager';
import type { OcrManager } from './OcrManager';
import type { PageBubbleOwnership } from './PageBubbleOwnership';
import type { SfxPolicyId } from '../../shared/sfx/sfxPolicy';
import type { RemoteEngineContext } from './RemoteEngineContext';
import { isRemoteServerError } from './RemoteServerClient';
import type { RemoteServerError } from './RemoteServerClient';
import { isRemoteStageFailLoudError } from './RemoteStageError';
import type { RemoteStageFallbackNotice } from './RemoteFallbackResolver';

/** Remote OCR recovery supplied by the caller that owns the server's fallback policy. */
export interface PageTextAnalysisRemoteFallback {
  /**
   * Resolves the already-cached local OCR tier to retry with.
   *
   * @param error - Remote OCR failure that triggered the fallback.
   * @returns A local tier ID, or `null` when no local OCR model is cached.
   */
  resolveOcrTier: (error: RemoteServerError) => Promise<string | null>;

  /**
   * Publishes the user-visible fallback notice.
   *
   * @param notice - Stage, server, reason, and local tier that handled the retry.
   * @returns Nothing.
   */
  notify: (notice: RemoteStageFallbackNotice) => void;
}

/** Inputs for the shared OCR + ownership prefix. */
export interface PageTextAnalysisInput {
  /** OCR manager that owns engine lifecycle (readers pass the concrete manager, Studio a port). */
  ocrManager: Pick<OcrManager, 'processImage'>;
  /** Page image bytes. */
  imageBuffer: ArrayBuffer;
  /** OCR tier id. */
  ocrTier: string;
  /** Page context for the filter battery and SFX policy. */
  ocrContext: {
    sourceLang?: string;
    pageWidth?: number;
    pageHeight?: number;
    sfxPolicy?: SfxPolicyId;
  };
  /** Ownership policy; omitted for the disabled bubble tier, which merges the page as one bucket. */
  ownership?: PageBubbleOwnership;
  /** Optional model-initialization reporting for the OCR stage. */
  onOcrLifecycle?: InitializationLifecycleCallback;
  /** Optional Remote GPU wiring forwarded to the OCR stage. */
  remoteContext?: RemoteEngineContext;
  /** Optional remote OCR fallback policy; omitted keeps remote failures loud. */
  remoteFallback?: PageTextAnalysisRemoteFallback;
}

/** What the shared prefix produces. */
export interface PageTextAnalysis {
  /** Recognized regions, their artwork marks, masks and prepared-line membership. */
  ocrResult: OcrResult;
  /** OCR tier that actually produced the result, after any safe local fallback. */
  ocrTier: string;
  /** Region-aligned balloon geometry, or undefined when no ownership policy ran. */
  bubbleGeometry?: BubbleGeometry;
}

/**
 * Runs the shared prefix: OCR (with ownership gating) then region geometry projection.
 *
 * @param input - Manager, image bytes, OCR context and optional ownership policy.
 * @returns Recognized regions plus their balloon geometry.
 * @throws The original stage error when no safe fallback applies, or an `Error` whose `cause` is
 *   the remote OCR failure when no local OCR model is cached.
 */
export async function analyzePageText(input: PageTextAnalysisInput): Promise<PageTextAnalysis> {
  const { ocrManager, ownership } = input;
  const analyzeWithTier = (tier: string) =>
    ocrManager.processImage(
      input.imageBuffer,
      tier,
      input.ocrContext,
      input.onOcrLifecycle,
      ownership ? { partitionLines: (lines) => ownership.partition(lines) } : undefined,
      input.remoteContext,
    );

  let usedOcrTier = input.ocrTier;
  let ocrResult: OcrResult;
  try {
    ocrResult = await analyzeWithTier(usedOcrTier);
  } catch (error) {
    // Balloon ownership runs inside the OCR stage, so a fail-loud bubble failure arrives here. It
    // belongs to another server/stage and must abort the page instead of triggering OCR fallback.
    if (isRemoteStageFailLoudError(error)) throw error;

    const fallback = input.remoteFallback;
    if (!fallback || !isRemoteServerError(error)) throw error;

    const fallbackTier = await fallback.resolveOcrTier(error);
    if (!fallbackTier) {
      throw new Error('Remote OCR failed and no local OCR model is cached.', { cause: error });
    }

    fallback.notify({
      stage: 'ocr',
      serverName: error.serverName,
      reason: error.message,
      fallbackLabel: fallbackTier,
    });
    usedOcrTier = fallbackTier;
    ocrResult = await analyzeWithTier(usedOcrTier);
  }

  return {
    ocrResult,
    ocrTier: usedOcrTier,
    bubbleGeometry: ownership?.geometryForRegions(ocrResult.groupLineIndices ?? []),
  };
}
