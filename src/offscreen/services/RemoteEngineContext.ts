/**
 * Shared per-job wiring for managers that can target Remote GPU engines.
 *
 * Managers receive only the registered server snapshots (and an optional page session), never
 * `PopupState`. This module turns a `remote:<serverId>:<modelId>` reference into the transport
 * endpoint the stage adapters already understand.
 */

import {
  resolveRemoteModel,
  type RemoteServerConfig,
  type RemoteStageKind,
} from '../../shared/remoteServer';
import type { RemoteEndpointConfig } from './RemoteServerClient';
import type { RemotePageSession } from './RemotePageSession';

/** Per-job inputs a manager needs to run one remote stage. */
export interface RemoteEngineContext {
  /** Registered server snapshots, typically `popupState.remoteServers`. */
  servers: readonly RemoteServerConfig[];
  /** Optional page session shared by the job's remote vision stages. */
  session?: RemotePageSession;
}

/**
 * Resolves one remote engine reference into a transport endpoint.
 *
 * Resolution is stage-aware: a model advertised for another stage is treated as unavailable rather
 * than silently routed to the wrong endpoint.
 *
 * @param servers - Registered server snapshots.
 * @param stage - Stage that will call the endpoint.
 * @param engineId - Candidate `remote:<serverId>:<modelId>` reference.
 * @returns The endpoint configuration, or `null` when the reference is stale.
 */
export function resolveRemoteEndpoint(
  servers: readonly RemoteServerConfig[],
  stage: RemoteStageKind,
  engineId: string,
): RemoteEndpointConfig | null {
  const resolved = resolveRemoteModel(servers, stage, engineId);
  if (!resolved) return null;

  const { server, model } = resolved;
  return {
    serverId: server.id,
    serverName: server.name,
    baseUrl: server.baseUrl,
    apiKey: server.apiKey,
    modelId: model.id,
    supportsPageCache: server.capabilities.supportsPageCache,
    maxImageMegapixels: server.capabilities.maxImageMegapixels,
    maxImageEdgePx: server.capabilities.maxImageEdgePx,
  };
}

/**
 * Resolves a remote engine reference or fails with an actionable configuration error.
 *
 * A stale reference must never degrade into a local tier: silently loading (or downloading) local
 * weights is exactly what selecting a remote engine opted out of.
 *
 * @param context - Remote wiring supplied by the caller, when any.
 * @param stage - Stage that will call the endpoint.
 * @param engineId - Selected `remote:<serverId>:<modelId>` reference.
 * @returns The endpoint configuration.
 * @throws When no registered server still advertises the referenced model for this stage.
 */
export function requireRemoteEndpoint(
  context: RemoteEngineContext | undefined,
  stage: RemoteStageKind,
  engineId: string,
): RemoteEndpointConfig {
  const endpoint = context ? resolveRemoteEndpoint(context.servers, stage, engineId) : null;
  if (!endpoint) {
    throw new Error(
      `Remote ${stage} engine "${engineId}" is not available on any registered server. ` +
      'Re-select the model or refresh the server capabilities.',
    );
  }
  return endpoint;
}
