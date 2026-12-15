import { BUBBLE_MODE_OPTIONS } from '../../shared/bubbleModes';
import { INPAINT_TIER_CATALOG } from '../../shared/inpaintTiers';
import { OCR_TIER_CATALOG } from '../../shared/ocrTiers';
import {
  DEFAULT_REMOTE_LOCAL_FALLBACKS,
  type RemoteLocalFallbackOverrides,
  type RemoteServerCapabilities,
} from '../../shared/remoteServer';

/** Response returned by the background `VALIDATE_REMOTE_SERVER` handler. */
export interface RemoteServerValidationResponse {
  ok: boolean;
  capabilities?: RemoteServerCapabilities;
  error?: string;
}

/** Editable per-stage fallback values before they are normalized into the saved config. */
export type FallbackValues = Record<keyof RemoteLocalFallbackOverrides, string>;

/** One stage selector rendered inside the collapsible fallback drawer. */
export interface FallbackSelector {
  key: keyof RemoteLocalFallbackOverrides;
  label: string;
  options: readonly { id: string; label: string }[];
}

/** Display order requested for inpaint fallbacks; `none` is a bypass, never a fallback. */
const INPAINT_FALLBACK_ORDER = ['telea', 'simple', 'stroke-fill', 'lama-manga', 'aotgan'];

/** Canonical per-stage local fallback selector catalogs. */
export const FALLBACK_SELECTORS: readonly FallbackSelector[] = [
  {
    key: 'ocr',
    label: 'OCR',
    options: [
      { id: DEFAULT_REMOTE_LOCAL_FALLBACKS.ocr, label: 'Auto (first cached tier)' },
      ...OCR_TIER_CATALOG.map((tier) => ({ id: tier.id, label: tier.name })),
    ],
  },
  {
    key: 'bubble',
    label: 'Layout',
    options: ['heuristic', 'off'].map((id) => ({
      id,
      label: BUBBLE_MODE_OPTIONS.find((mode) => mode.id === id)?.name ?? id,
    })),
  },
  {
    key: 'inpaint',
    label: 'Inpaint',
    options: INPAINT_FALLBACK_ORDER.flatMap((id) => {
      const tier = INPAINT_TIER_CATALOG.find((candidate) => candidate.id === id);
      return tier ? [{ id, label: tier.name }] : [];
    }),
  },
  {
    key: 'translate',
    label: 'Translate',
    options: [
      { id: 'gg-translate', label: 'Google Translate' },
      { id: 'cloudflare-translate', label: 'Cloudflare AI Translator' },
    ],
  },
];

/** Canonical zero-download defaults used to detect whether the drawer was customized. */
export const DEFAULT_FALLBACK_VALUES: FallbackValues = { ...DEFAULT_REMOTE_LOCAL_FALLBACKS };

/**
 * Probes a Remote GPU server through the background-owned RPC route.
 *
 * @param baseUrl - Normalized HTTP(S) gateway root.
 * @param apiKey - Bearer token, or an empty string for an unauthenticated server.
 * @returns The background validation result.
 */
export function validateRemoteServerViaBackground(
  baseUrl: string,
  apiKey: string,
): Promise<RemoteServerValidationResponse> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: 'VALIDATE_REMOTE_SERVER',
        target: 'background',
        source: 'popup',
        request: true,
        payload: { baseUrl, apiKey },
      },
      (response: RemoteServerValidationResponse | undefined) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response ?? { ok: false, error: 'No response from background validator.' });
      },
    );
  });
}

/**
 * Re-fetches one saved server's capability snapshot through the background RPC route.
 *
 * @param serverId - Stable ID of the saved server.
 * @returns The refresh result; `capabilities` is absent on failure.
 */
export function refreshRemoteServerViaBackground(serverId: string): Promise<RemoteServerValidationResponse> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: 'REFRESH_REMOTE_SERVER',
        target: 'background',
        source: 'popup',
        request: true,
        payload: { serverId },
      },
      (response: RemoteServerValidationResponse | undefined) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response ?? { ok: false, error: 'No response from background refresh.' });
      },
    );
  });
}

/**
 * Checks whether any edited fallback differs from the canonical zero-download default.
 *
 * @param values - Current fallback selector values.
 * @returns True when at least one stage was customized.
 */
export function hasCustomFallbacks(values: FallbackValues): boolean {
  return (Object.keys(DEFAULT_FALLBACK_VALUES) as Array<keyof FallbackValues>).some(
    (key) => values[key] !== DEFAULT_FALLBACK_VALUES[key],
  );
}
