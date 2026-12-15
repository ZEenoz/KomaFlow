/**
 * Shared contract for user-registered Remote GPU servers.
 *
 * This module is the single source of truth for server configuration, capability descriptors,
 * `remote:<serverId>:<modelId>` engine references, URL validation, and preset composition.
 */

import type { PipelinePreset } from './pipelinePresets';
import type { StructuredOutputModeId } from './translation/outputModes';
import { DEFAULT_POPUP_STATE } from './types';

/** Prefix carried by every remote engine reference. */
export const REMOTE_ENGINE_PREFIX = 'remote:';

/** Maximum number of user-registered remote servers retained in popup state. */
export const MAX_REMOTE_SERVERS = 10;

/** Remote GPU Gateway protocol version understood by this client. */
export const REMOTE_PROTOCOL_VERSION = 1;

/** Default zero-download local fallback selected for each remote stage. */
export const DEFAULT_REMOTE_LOCAL_FALLBACKS = {
  ocr: 'auto-cached',
  bubble: 'heuristic',
  inpaint: 'telea',
  translate: 'gg-translate',
} as const;

/** Pipeline stage that can either run locally or target one remote model. */
export type RemoteStageKind = 'ocr' | 'bubble' | 'inpaint' | 'translate';

/** Canonical reference to a model exposed by one registered remote server. */
export type RemoteEngineId = `remote:${string}:${string}`;

/** One model advertised by a remote server for a single pipeline stage. */
export interface RemoteModelDescriptor {
  /** Model ID unique within its stage on this server (for example `v6-manga`). */
  id: string;
  /** Human-readable label shown in engine selectors. */
  name: string;
  /** Optional short badge such as `CUDA` or `Manga CJK`. */
  tag?: string;
}

/** Translate-specific descriptor carrying structured-output and context metadata. */
export interface RemoteTranslateModelDescriptor extends RemoteModelDescriptor {
  /** Structured-output tier the server advertises; absent means the client assumes JSON schema. */
  outputMode?: StructuredOutputModeId;
  /** Optional advertised context window in tokens. */
  contextSize?: number;
}

/** Capability snapshot returned by `GET /api/v1/capabilities`. */
export interface RemoteServerCapabilities {
  /** Gateway protocol version; the client supports {@link REMOTE_PROTOCOL_VERSION}. */
  protocolVersion: number;
  /** Human-readable server name advertised by the gateway. */
  serverName: string;
  /** Optional GPU summary badge such as `2x Tesla T4 (30 GB)`. */
  gpuSummary?: string;
  /** True when the server supports ephemeral page caching through `/api/v1/pages`. */
  supportsPageCache?: boolean;
  /** Maximum accepted total image size in megapixels. */
  maxImageMegapixels?: number;
  /** Maximum accepted single image edge in pixels. */
  maxImageEdgePx?: number;
  /** Lifetime of a cached page image in seconds. */
  pageCacheTtlSec?: number;
  /** OCR models available on the server. */
  ocr: RemoteModelDescriptor[];
  /** Bubble/layout models available on the server. */
  bubble: RemoteModelDescriptor[];
  /** Inpaint models available on the server. */
  inpaint: RemoteModelDescriptor[];
  /** Translation models available on the server. */
  translate: RemoteTranslateModelDescriptor[];
}

/** Optional per-stage override of the zero-download local fallback. */
export interface RemoteLocalFallbackOverrides {
  /** Preferred cached local OCR tier ID, or `auto-cached` to pick the first cached tier. */
  ocr?: string;
  /** Local bubble mode used when the remote stage fails without a cached local model. */
  bubble?: 'heuristic' | 'off';
  /** Built-in or already-cached local inpaint tier used when the remote stage fails. */
  inpaint?: string;
  /** Local or cloud translation fallback used when the fallback chain is empty. */
  translate?: string;
}

/** Persisted registration of one self-hosted Remote GPU server. */
export interface RemoteServerConfig {
  /** Stable unique identifier in the `rsrv_<uuid>` form; never contains a colon. */
  id: string;
  /** User-facing server nickname. */
  name: string;
  /** Normalized HTTP(S) base URL without a trailing slash. */
  baseUrl: string;
  /** Bearer token sent as `Authorization: Bearer <apiKey>`; may be empty for open servers. */
  apiKey: string;
  /** When true, a failing stage warns the user and falls back to a zero-download local engine. */
  fallbackToLocal: boolean;
  /** Optional power-user per-stage local fallback overrides. */
  localFallbacks?: RemoteLocalFallbackOverrides;
  /** Last discovered capabilities snapshot, kept for offline popup rendering. */
  capabilities: RemoteServerCapabilities;
  /** Unix epoch milliseconds of the last successful capability refresh. */
  capabilitiesFetchedAt: number;
}

/** Maps a stage kind to the descriptor shape that stage advertises. */
export type RemoteStageModel<S extends RemoteStageKind> = S extends 'translate'
  ? RemoteTranslateModelDescriptor
  : RemoteModelDescriptor;

/** Server and model resolved from one remote engine reference. */
export interface ResolvedRemoteModel<S extends RemoteStageKind> {
  /** Server that owns the referenced model. */
  server: RemoteServerConfig;
  /** Model advertised by that server for the requested stage. */
  model: RemoteStageModel<S>;
}

/** Prefix used for preset IDs derived from a remote server. */
const REMOTE_PRESET_ID_PREFIX = 'remote-preset-';

/** Display suffix appended to a server name when composing a preset. */
const REMOTE_PRESET_NAME_SUFFIX = ' (Remote)';

/** Display name used when a server has no usable nickname. */
const DEFAULT_REMOTE_PRESET_NAME = 'Remote GPU';

/** Disabled colorization tier used because remote colorization is out of scope in v1. */
const DEFAULT_REMOTE_PRESET_COLOR_ID = 'none';

/** Number of octets in an IPv4 address. */
const IPV4_OCTET_COUNT = 4;

/** Smallest valid IPv4 octet value. */
const IPV4_MIN_OCTET = 0;

/** Largest valid IPv4 octet value. */
const IPV4_MAX_OCTET = 255;

/**
 * RFC 1918 private IPv4 blocks as `[firstOctet, secondOctetMin, secondOctetMax]`.
 *
 * A block matches when the first octet is equal and the second octet lies in the inclusive range.
 */
const RFC1918_PRIVATE_BLOCKS: ReadonlyArray<readonly [number, number, number]> = [
  [10, 0, 255],
  [172, 16, 31],
  [192, 168, 168],
];

/** Hostnames that may use plain HTTP because traffic never leaves the machine. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Formats a server and model pair as its canonical remote engine reference.
 *
 * @param serverId - Stable server ID; must not contain a colon so the reference stays parseable.
 * @param modelId - Model ID; may contain colons, so tagged model names survive the round trip.
 * @returns The canonical `remote:<serverId>:<modelId>` reference.
 * @throws When either identifier is empty or the server ID contains a colon.
 */
export function formatRemoteEngineId(serverId: string, modelId: string): RemoteEngineId {
  if (!serverId.trim() || !modelId.trim()) {
    throw new Error('Remote engine IDs require both a server ID and a model ID.');
  }
  if (serverId.includes(':')) {
    throw new Error('Remote server IDs cannot contain a colon.');
  }
  return `${REMOTE_ENGINE_PREFIX}${serverId}:${modelId}`;
}

/**
 * Parses a canonical remote engine reference, splitting on the first two colons only.
 *
 * @param id - Candidate engine identifier.
 * @returns The server and model IDs, or `null` when the identifier is not a valid remote reference.
 */
export function parseRemoteEngineId(id: string): { serverId: string; modelId: string } | null {
  if (typeof id !== 'string' || !id.startsWith(REMOTE_ENGINE_PREFIX)) return null;

  const remainder = id.slice(REMOTE_ENGINE_PREFIX.length);
  const separatorIndex = remainder.indexOf(':');
  if (separatorIndex <= 0 || separatorIndex === remainder.length - 1) return null;

  return {
    serverId: remainder.slice(0, separatorIndex),
    modelId: remainder.slice(separatorIndex + 1),
  };
}

/**
 * Checks whether a value is a valid remote engine reference.
 *
 * @param value - Value read from storage, a preset, or a UI control.
 * @returns True when the value parses as `remote:<serverId>:<modelId>`.
 */
export function isRemoteEngineId(value: unknown): value is RemoteEngineId {
  return typeof value === 'string' && parseRemoteEngineId(value) !== null;
}

/**
 * Parses dotted IPv4 text into octets.
 *
 * @param hostname - URL hostname, which is bracketed for IPv6 hosts.
 * @returns Four numeric octets, or `null` when the host is not a well-formed IPv4 address.
 */
function parseIpv4Octets(hostname: string): number[] | null {
  const parts = hostname.split('.');
  if (parts.length !== IPV4_OCTET_COUNT) return null;

  const octets = parts.map(Number);
  const valid = octets.every(
    (octet) => Number.isInteger(octet) && octet >= IPV4_MIN_OCTET && octet <= IPV4_MAX_OCTET,
  );
  return valid ? octets : null;
}

/**
 * Checks whether a hostname is loopback or inside an RFC 1918 private block.
 *
 * @param hostname - URL hostname to inspect.
 * @returns True when plain HTTP is acceptable because the host is local or on the LAN.
 */
function isLocalOrPrivateNetworkHost(hostname: string): boolean {
  if (LOOPBACK_HOSTS.has(hostname)) return true;

  const octets = parseIpv4Octets(hostname);
  if (!octets) return false;

  return RFC1918_PRIVATE_BLOCKS.some(
    ([first, secondMin, secondMax]) =>
      octets[0] === first && octets[1] >= secondMin && octets[1] <= secondMax,
  );
}

/**
 * Validates and normalizes a user-entered Remote GPU server base URL.
 *
 * HTTPS is accepted for any host. Plain HTTP is accepted only for loopback and RFC 1918 LAN
 * addresses so a home-PC server works without weakening every public registration. Credentials,
 * non-HTTP schemes, query strings, and fragments are rejected because the gateway appends its own
 * `/api/v1` paths.
 *
 * @param raw - User input from the add/edit server form.
 * @returns A normalized base URL without a trailing slash, or an explanatory validation error.
 */
export function validateRemoteServerBaseUrl(raw: string): { normalized?: string; error?: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { error: 'Base URL is required.' };
  }

  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { error: 'Base URL must be an absolute HTTP(S) URL.' };
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { error: 'Base URL must use HTTPS, or HTTP for a local or LAN host.' };
  }
  if (url.username || url.password) {
    return { error: 'Base URL cannot contain credentials; enter the API key in its own field.' };
  }
  if (url.search || url.hash) {
    return { error: 'Base URL cannot contain a query string or fragment.' };
  }
  if (url.protocol === 'http:' && !isLocalOrPrivateNetworkHost(url.hostname)) {
    return { error: 'Plain HTTP is only allowed for localhost or private LAN addresses; use HTTPS.' };
  }

  return { normalized: url.toString().replace(/\/+$/, '') };
}

/**
 * Resolves one remote engine reference against the registered server snapshots.
 *
 * Resolution is stage-aware: an ID that points at an existing model in the wrong stage returns
 * `null` instead of being treated as a valid selection.
 *
 * @param servers - Registered servers, typically `popupState.remoteServers`.
 * @param stage - Pipeline stage the reference must belong to.
 * @param engineId - Candidate `remote:<serverId>:<modelId>` reference.
 * @returns The owning server and advertised model, or `null` when the reference is stale.
 */
export function resolveRemoteModel<S extends RemoteStageKind>(
  servers: readonly RemoteServerConfig[],
  stage: S,
  engineId: string,
): ResolvedRemoteModel<S> | null {
  const parsed = parseRemoteEngineId(engineId);
  if (!parsed) return null;

  const server = servers.find((candidate) => candidate.id === parsed.serverId);
  if (!server) return null;

  const rawModels = server.capabilities?.[stage];
  if (!Array.isArray(rawModels)) return null;

  const models = rawModels as unknown as ReadonlyArray<RemoteStageModel<S>>;
  const model = models.find((candidate) => candidate.id === parsed.modelId);
  return model ? { server, model } : null;
}

/**
 * Builds a complete pipeline preset from the first model a server advertises per stage.
 *
 * Stages the server does not advertise keep the canonical local defaults, so the preset is always
 * valid even for a server that only exposes one or two capabilities.
 *
 * @param server - Remote server whose capability snapshot supplies the selection.
 * @returns A full preset referencing every available remote model.
 */
export function buildPresetFromRemoteServer(server: RemoteServerConfig): PipelinePreset {
  /**
   * Selects the first advertised model for one stage.
   *
   * @param stage - Stage to inspect.
   * @returns The canonical remote engine reference, or `null` when the stage is empty.
   */
  const firstRemoteId = (stage: RemoteStageKind): RemoteEngineId | null => {
    const model = server.capabilities?.[stage]?.[0];
    return model ? formatRemoteEngineId(server.id, model.id) : null;
  };

  return {
    id: `${REMOTE_PRESET_ID_PREFIX}${server.id}`,
    name: server.name.trim()
      ? `${server.name.trim()}${REMOTE_PRESET_NAME_SUFFIX}`
      : DEFAULT_REMOTE_PRESET_NAME,
    activeEngineId: firstRemoteId('translate') ?? DEFAULT_POPUP_STATE.activeEngineId,
    activeInpaintId: firstRemoteId('inpaint') ?? DEFAULT_POPUP_STATE.activeInpaintId,
    activeColorId: DEFAULT_POPUP_STATE.activeColorId ?? DEFAULT_REMOTE_PRESET_COLOR_ID,
    activeOcrId: firstRemoteId('ocr') ?? DEFAULT_POPUP_STATE.activeOcrId,
    bubbleMode: firstRemoteId('bubble') ?? DEFAULT_POPUP_STATE.bubbleMode,
    renderFontPresetId: DEFAULT_POPUP_STATE.renderFontPresetId,
  };
}
