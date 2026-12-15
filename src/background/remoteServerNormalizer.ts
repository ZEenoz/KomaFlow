/**
 * Background-boundary normalization and connection probing for Remote GPU servers.
 * Server snapshots are sanitized here before `normalizePopupState` validates remote engine
 * references; the probe backs the VALIDATE/REFRESH RPC handlers in `background/index.ts`.
 */
import { BUBBLE_MODE_OPTIONS } from '../shared/bubbleModes';
import { SUPPORTED_INPAINT_IDS } from '../shared/inpaintTiers';
import { OCR_TIER_CATALOG } from '../shared/ocrTiers';
import modelsRegistryData from '../shared/models-registry.json';
import { isStructuredOutputModeId } from '../shared/translation/outputModes';
import {
  DEFAULT_REMOTE_LOCAL_FALLBACKS, MAX_REMOTE_SERVERS, REMOTE_PROTOCOL_VERSION,
  validateRemoteServerBaseUrl, type RemoteLocalFallbackOverrides,
  type RemoteModelDescriptor, type RemoteServerCapabilities,
  type RemoteServerConfig, type RemoteTranslateModelDescriptor,
} from '../shared/remoteServer';
/** Defaults, endpoint paths, and probe timeouts. */
const DEFAULT_REMOTE_SERVER_NAME = 'Remote GPU';
const CAPABILITIES_PATH = '/api/v1/capabilities';
const HEALTH_PATH = '/api/v1/health';
const CAPABILITIES_TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 5_000;
/** Local bubble modes that never download weights. */
const ZERO_DOWNLOAD_BUBBLE_MODES = new Set(
  BUBBLE_MODE_OPTIONS.filter((option) => !option.isModel).map((option) => option.id),
);
/** Local OCR fallbacks: automatic cached selection plus every catalog tier. */
const LOCAL_OCR_FALLBACK_IDS = new Set([DEFAULT_REMOTE_LOCAL_FALLBACKS.ocr, ...OCR_TIER_CATALOG.map((tier) => tier.id)]);
/** Local translation fallbacks: built-ins plus WebLLM registry models. */
const LOCAL_TRANSLATE_FALLBACK_IDS = new Set([
  'gg-translate', 'cloudflare-translate',
  ...modelsRegistryData.filter((model) => model.engine === 'webllm').map((model) => model.id),
]);
/** Outcome of probing one server's capabilities endpoint. */
export type RemoteServerValidationResult =
  | { ok: true; capabilities: RemoteServerCapabilities; health?: unknown }
  | { ok: false; error: string };
/** Checks whether a value is a non-null, non-array object. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** Checks whether a value is a finite positive number. */
const isPositiveNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;
/** Serializes JSON-like values with sorted keys so equality ignores property order. */
function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  if (!isRecord(value)) return JSON.stringify(value) ?? 'undefined';
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${key}:${stableKey(value[key])}`).join(',')}}`;
}
/** Sanitizes one capability array; translate entries keep structured-output metadata. */
function normalizeModels(raw: unknown, translate = false): RemoteModelDescriptor[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!id || !name) return [];
    const tag = typeof entry.tag === 'string' && entry.tag.trim() ? { tag: entry.tag.trim() } : {};
    const model: RemoteTranslateModelDescriptor = { id, name, ...tag };
    if (!translate) return [model];
    if (isStructuredOutputModeId(entry.outputMode)) model.outputMode = entry.outputMode;
    if (isPositiveNumber(entry.contextSize)) model.contextSize = entry.contextSize;
    return [model];
  });
}
/** Sanitizes a persisted capability snapshot, preserving valid optional fields. */
function normalizeCapabilities(raw: unknown, fallbackName: string): RemoteServerCapabilities {
  const value = isRecord(raw) ? raw : {};
  const rawName = typeof value.serverName === 'string' ? value.serverName.trim() : '';
  const capabilities: RemoteServerCapabilities = {
    protocolVersion: isPositiveNumber(value.protocolVersion) ? value.protocolVersion : REMOTE_PROTOCOL_VERSION,
    serverName: rawName || fallbackName,
    ocr: normalizeModels(value.ocr),
    bubble: normalizeModels(value.bubble),
    inpaint: normalizeModels(value.inpaint),
    translate: normalizeModels(value.translate, true) as RemoteTranslateModelDescriptor[],
  };
  if (typeof value.gpuSummary === 'string' && value.gpuSummary.trim()) capabilities.gpuSummary = value.gpuSummary.trim();
  if (typeof value.supportsPageCache === 'boolean') capabilities.supportsPageCache = value.supportsPageCache;
  for (const key of ['maxImageMegapixels', 'maxImageEdgePx', 'pageCacheTtlSec'] as const) {
    if (isPositiveNumber(value[key])) capabilities[key] = value[key];
  }
  return capabilities;
}
/** Sanitizes per-stage zero-download fallback overrides; invalid values reset to defaults. */
function normalizeLocalFallbacks(raw: unknown): RemoteLocalFallbackOverrides | undefined {
  if (!isRecord(raw)) return undefined;
  const pick = (value: unknown, allowed: ReadonlySet<string>, fallback: string): string =>
    typeof value === 'string' && allowed.has(value) ? value : fallback;
  const fallbacks: RemoteLocalFallbackOverrides = {};
  if ('ocr' in raw) fallbacks.ocr = pick(raw.ocr, LOCAL_OCR_FALLBACK_IDS, DEFAULT_REMOTE_LOCAL_FALLBACKS.ocr);
  if ('bubble' in raw) fallbacks.bubble = pick(raw.bubble, ZERO_DOWNLOAD_BUBBLE_MODES, DEFAULT_REMOTE_LOCAL_FALLBACKS.bubble) as 'heuristic' | 'off';
  if ('inpaint' in raw) fallbacks.inpaint = pick(raw.inpaint, SUPPORTED_INPAINT_IDS, DEFAULT_REMOTE_LOCAL_FALLBACKS.inpaint);
  if ('translate' in raw) fallbacks.translate = pick(raw.translate, LOCAL_TRANSLATE_FALLBACK_IDS, DEFAULT_REMOTE_LOCAL_FALLBACKS.translate);
  return Object.keys(fallbacks).length > 0 ? fallbacks : undefined;
}
/** Sanitizes one persisted server registration, or returns `null` when unusable. */
function normalizeServer(entry: unknown): RemoteServerConfig | null {
  if (!isRecord(entry)) return null;
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  const target = validateRemoteServerBaseUrl(typeof entry.baseUrl === 'string' ? entry.baseUrl : '');
  if (!id || id.includes(':') || !target.normalized) return null;
  const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
  const capabilities = normalizeCapabilities(entry.capabilities, rawName || DEFAULT_REMOTE_SERVER_NAME);
  const fetchedAt = typeof entry.capabilitiesFetchedAt === 'number' && Number.isFinite(entry.capabilitiesFetchedAt)
    ? entry.capabilitiesFetchedAt : 0;
  const server: RemoteServerConfig = {
    id,
    name: rawName || capabilities.serverName || DEFAULT_REMOTE_SERVER_NAME,
    baseUrl: target.normalized,
    apiKey: typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '',
    fallbackToLocal: entry.fallbackToLocal === true,
    capabilities,
    capabilitiesFetchedAt: fetchedAt,
  };
  const localFallbacks = normalizeLocalFallbacks(entry.localFallbacks);
  if (localFallbacks) server.localFallbacks = localFallbacks;
  return server;
}
/**
 * Sanitizes the persisted remote server list before any engine reference is validated.
 *
 * @param raw - Untrusted `PopupState.remoteServers` value.
 * @returns Valid servers capped at {@link MAX_REMOTE_SERVERS}, plus a structural change flag.
 */
export function normalizeRemoteServers(raw: unknown): { servers: RemoteServerConfig[]; changed: boolean } {
  const servers: RemoteServerConfig[] = [];
  const seenIds = new Set<string>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (servers.length >= MAX_REMOTE_SERVERS) break;
    const server = normalizeServer(entry);
    if (!server || seenIds.has(server.id)) continue;
    seenIds.add(server.id);
    servers.push(server);
  }
  return { servers, changed: stableKey(servers) !== stableKey(raw) };
}
/** Builds an actionable message for a failed HTTP response. */
function describeHttpFailure(response: Response): string {
  if (response.status === 401 || response.status === 403) return `Authentication failed (HTTP ${response.status}). Check the API key for this server.`;
  if (response.status === 404) return 'No Remote GPU Gateway found at this URL (HTTP 404). Use the server root without /api/v1.';
  if (response.status >= 500) return `Server error (HTTP ${response.status}). The GPU backend may still be starting; retry shortly.`;
  return `Server rejected the connection (HTTP ${response.status}).`;
}
/**
 * Validates a Remote GPU server URL/key and fetches its capability snapshot.
 *
 * @param baseUrl - Base URL entered by the user; validated and normalized before probing.
 * @param apiKey - Bearer token; an empty string probes an unauthenticated server.
 * @param fetchImpl - Fetch implementation, injectable for tests.
 * @returns Sanitized capabilities plus an optional health snapshot, or an actionable error.
 */
export async function validateRemoteServerConnection(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RemoteServerValidationResult> {
  const normalized = validateRemoteServerBaseUrl(baseUrl);
  if (!normalized.normalized) return { ok: false, error: normalized.error ?? 'Base URL is invalid.' };
  const root = normalized.normalized;
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  let response: Response;
  try {
    response = await fetchImpl(`${root}${CAPABILITIES_PATH}`, {
      headers,
      signal: AbortSignal.timeout(CAPABILITIES_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
    return {
      ok: false,
      error: timedOut
        ? `Timed out after ${CAPABILITIES_TIMEOUT_MS / 1000}s reaching ${root}. Check the tunnel URL and that the server is running.`
        : `Could not reach ${root} (${error instanceof Error ? error.message : String(error)}). Check the tunnel URL and that the server is running.`,
    };
  }
  if (!response.ok) return { ok: false, error: describeHttpFailure(response) };
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, error: `${root} returned invalid JSON from ${CAPABILITIES_PATH}.` };
  }
  if (!isRecord(payload) || !isPositiveNumber(payload.protocolVersion)) {
    return { ok: false, error: 'The response is not KomaFlow Remote GPU Gateway capabilities (missing protocolVersion). Use the gateway root URL, not a model endpoint.' };
  }
  const capabilities = normalizeCapabilities(payload, DEFAULT_REMOTE_SERVER_NAME);
  if (capabilities.protocolVersion !== REMOTE_PROTOCOL_VERSION) {
    return { ok: false, error: `Server speaks protocol v${capabilities.protocolVersion}; this extension supports v${REMOTE_PROTOCOL_VERSION}. Update KomaFlow or the server.` };
  }
  const health = await fetchImpl(`${root}${HEALTH_PATH}`, {
    headers,
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
  }).then((res) => (res.ok ? res.json() : undefined)).catch(() => undefined);
  return health === undefined ? { ok: true, capabilities } : { ok: true, capabilities, health };
}
