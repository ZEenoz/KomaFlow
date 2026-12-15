/**
 * Zero-download local fallbacks for failed Remote GPU stages.
 *
 * When a server opts into `fallbackToLocal`, a failed stage may only retry with a built-in CPU
 * engine or an already-cached local model. This module owns that policy so the reader, Studio, and
 * the pipeline all resolve the same safe tier instead of each deciding when a download is allowed.
 */

import { BUILTIN_INPAINT_IDS } from '../../shared/inpaintTiers';
import { OCR_TIER_CATALOG } from '../../shared/ocrTiers';
import {
  DEFAULT_REMOTE_LOCAL_FALLBACKS,
  type RemoteServerConfig,
} from '../../shared/remoteServer';
import type { RemoteStageFallbackMessage } from '../../shared/types';
import { inpaintRegistry } from '../engines/inpaint/inpaintRegistry';
import { InpaintCacheManager } from './InpaintCacheManager';
import type { InpaintTier } from './InpaintManager';
import { OcrCacheManager } from './OcrCacheManager';

/** User-visible details of one per-stage fallback, shared with the runtime message contract. */
export type RemoteStageFallbackNotice = RemoteStageFallbackMessage['payload'];

/** OCR tiers tried first because they are the smallest cached models to run locally. */
const PREFERRED_OCR_FALLBACK_TIERS = ['v6-tiny', 'v6-small'] as const;

/** Set form of {@link PREFERRED_OCR_FALLBACK_TIERS} used when building the search order. */
const PREFERRED_OCR_FALLBACK_TIER_IDS = new Set<string>(PREFERRED_OCR_FALLBACK_TIERS);

/**
 * Built-in inpaint tiers that need no model weights at all.
 *
 * `none` is excluded because it is a bypass, not a fallback that cleans the page.
 */
const BUILT_IN_INPAINT_TIERS: ReadonlySet<string> = new Set(
  [...BUILTIN_INPAINT_IDS].filter((tierId) => tierId !== 'none'),
);

/** Every local OCR tier, in the order a cached fallback is searched. */
const OCR_FALLBACK_ORDER: readonly string[] = [
  ...PREFERRED_OCR_FALLBACK_TIERS,
  ...OCR_TIER_CATALOG.map((tier) => tier.id).filter(
    (tierId) => !PREFERRED_OCR_FALLBACK_TIER_IDS.has(tierId),
  ),
];

/** Catalog lookup used to ignore stale OCR overrides. */
const OCR_TIER_IDS: ReadonlySet<string> = new Set(OCR_TIER_CATALOG.map((tier) => tier.id));

/**
 * Resolves an already-cached local OCR tier without downloading one.
 *
 * The server's explicit `localFallbacks.ocr` preference is tried first when it names a real local
 * tier; otherwise the smallest catalog tiers are checked in order. A server with no cached local
 * OCR model returns `null`, which callers must surface as a loud failure rather than a download.
 *
 * @param server - Remote server whose fallback preferences apply.
 * @param isCachedFn - Cache predicate; defaults to the OCR Cache API check.
 * @returns A cached local OCR tier ID, or `null` when every local OCR model is absent.
 */
export async function resolveSafeLocalOcrFallback(
  server: RemoteServerConfig,
  isCachedFn: (tierId: string) => Promise<boolean> = OcrCacheManager.isModelCached,
): Promise<string | null> {
  const preferred = server.localFallbacks?.ocr;
  const ordered =
    preferred && preferred !== DEFAULT_REMOTE_LOCAL_FALLBACKS.ocr && OCR_TIER_IDS.has(preferred)
      ? [preferred, ...OCR_FALLBACK_ORDER.filter((tierId) => tierId !== preferred)]
      : OCR_FALLBACK_ORDER;

  for (const tierId of ordered) {
    if (await isCachedFn(tierId)) return tierId;
  }
  return null;
}

/**
 * Resolves the built-in layout tier used after a remote bubble failure.
 *
 * @param server - Remote server whose fallback preferences apply.
 * @returns The configured local mode, defaulting to `heuristic` because it needs no model weights.
 */
export function resolveSafeLocalBubbleFallback(
  server: RemoteServerConfig,
): 'heuristic' | 'off' {
  return server.localFallbacks?.bubble === 'off' ? 'off' : 'heuristic';
}

/**
 * Resolves the local inpaint tier used after a remote inpaint failure.
 *
 * Built-in tiers run immediately. A configured neural tier is reused only when every one of its
 * assets is already cached; otherwise the caller gets `telea`, so a fallback never downloads.
 *
 * @param server - Remote server whose fallback preferences apply.
 * @param isCachedFn - Neural-tier cache predicate; defaults to the inpaint Cache API check.
 * @returns A safe local inpaint tier.
 */
export async function resolveSafeLocalInpaintFallback(
  server: RemoteServerConfig,
  isCachedFn: (tierId: string) => Promise<boolean> = isNeuralInpaintTierCached,
): Promise<InpaintTier> {
  const requested = server.localFallbacks?.inpaint ?? DEFAULT_REMOTE_LOCAL_FALLBACKS.inpaint;
  const canonical = requested === 'aot' ? 'aotgan' : requested;

  if (BUILT_IN_INPAINT_TIERS.has(canonical)) return canonical as InpaintTier;

  const isNeuralTier = Object.prototype.hasOwnProperty.call(inpaintRegistry, canonical);
  if (isNeuralTier && (await isCachedFn(canonical))) return canonical as InpaintTier;

  return DEFAULT_REMOTE_LOCAL_FALLBACKS.inpaint;
}

/**
 * Emits the non-blocking fallback notice consumed by the reader and Studio.
 *
 * @param payload - Stage, owning server, failure reason, and local engine that took over.
 * @returns Nothing; delivery failures are logged because a notice must never fail the page.
 */
export function emitRemoteStageFallback(payload: RemoteStageFallbackNotice): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;

  try {
    Promise.resolve(
      chrome.runtime.sendMessage({
        type: 'REMOTE_STAGE_FALLBACK',
        target: 'background',
        source: 'offscreen',
        event: true,
        payload,
      }),
    ).catch((error: unknown) => {
      console.warn('[RemoteFallbackResolver] Failed to emit remote fallback notice:', error);
    });
  } catch (error) {
    console.warn('[RemoteFallbackResolver] Failed to emit remote fallback notice:', error);
  }
}

/**
 * Checks whether every asset of a neural inpaint tier is cached.
 *
 * @param tierId - Registry ID such as `lama-manga`.
 * @returns True when the model and all of its external data files are cached.
 */
async function isNeuralInpaintTierCached(tierId: string): Promise<boolean> {
  const entry = inpaintRegistry[tierId];
  if (!entry) return false;

  const assets = [entry.onnxUrl, entry.dataUrl].filter(
    (url): url is string => typeof url === 'string' && url.length > 0,
  );
  if (assets.length === 0) return false;

  const cached = await Promise.all(assets.map((url) => InpaintCacheManager.isModelCached(url)));
  return cached.every(Boolean);
}
