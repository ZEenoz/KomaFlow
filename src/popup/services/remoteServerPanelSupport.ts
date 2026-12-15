import type { PopupState } from '../../shared/types';
import { DEFAULT_POPUP_STATE } from '../../shared/types';

/**
 * Extracts the host shown on a saved server card.
 *
 * @param baseUrl - Normalized gateway root.
 * @returns The URL host, or the raw URL when parsing fails.
 */
export function displayRemoteServerHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/**
 * Clears active engine references that belong to a deleted server.
 *
 * @param state - Current popup state.
 * @param serverId - Server being removed.
 * @returns The partial state update that repairs stale remote references.
 */
export function clearRemoteServerReferences(state: PopupState, serverId: string): Partial<PopupState> {
  const prefix = `remote:${serverId}:`;
  const isMine = (value?: string): boolean => Boolean(value?.startsWith(prefix));
  const presets = (state.presets ?? []).map((preset) => ({
    ...preset,
    ...(isMine(preset.activeEngineId) ? { activeEngineId: DEFAULT_POPUP_STATE.activeEngineId } : {}),
    ...(isMine(preset.activeInpaintId) ? { activeInpaintId: DEFAULT_POPUP_STATE.activeInpaintId } : {}),
    ...(isMine(preset.activeOcrId) ? { activeOcrId: DEFAULT_POPUP_STATE.activeOcrId } : {}),
    ...(isMine(preset.bubbleMode) ? { bubbleMode: DEFAULT_POPUP_STATE.bubbleMode } : {}),
  }));
  return {
    ...(isMine(state.activeEngineId) ? { activeEngineId: DEFAULT_POPUP_STATE.activeEngineId } : {}),
    ...(isMine(state.activeInpaintId) ? { activeInpaintId: DEFAULT_POPUP_STATE.activeInpaintId } : {}),
    ...(isMine(state.activeOcrId) ? { activeOcrId: DEFAULT_POPUP_STATE.activeOcrId } : {}),
    ...(isMine(state.bubbleMode) ? { bubbleMode: DEFAULT_POPUP_STATE.bubbleMode } : {}),
    fallbackChain: (state.fallbackChain ?? []).filter((id) => !isMine(id)),
    ...(state.presets ? { presets } : {}),
  };
}
