import { useState } from 'react';
import { Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { PopupState } from '../../shared/types';
import {
  MAX_REMOTE_SERVERS,
  buildPresetFromRemoteServer,
  type RemoteServerConfig,
  type RemoteStageKind,
} from '../../shared/remoteServer';
import AddRemoteServerForm from './AddRemoteServerForm';
import { refreshRemoteServerViaBackground } from '../services/remoteServerFormSupport';
import { clearRemoteServerReferences, displayRemoteServerHost } from '../services/remoteServerPanelSupport';

interface RemoteServersPanelProps {
  state: PopupState;
  updateState: (updates: Partial<PopupState>) => void;
}

/** Stage order used by the compact discovered-model count row. */
const STAGE_ORDER: readonly RemoteStageKind[] = ['ocr', 'bubble', 'inpaint', 'translate'];

/** Short labels for the discovered-model count row. */
const STAGE_LABELS: Record<RemoteStageKind, string> = {
  ocr: 'OCR',
  bubble: 'Layout',
  inpaint: 'Inpaint',
  translate: 'Translate',
};

/**
 * Renders saved Remote GPU servers with refresh, preset, edit, and delete actions.
 *
 * @param props - Live popup state and its updater.
 * @returns The remote server management panel.
 */
export default function RemoteServersPanel({ state, updateState }: RemoteServersPanelProps) {
  const [isAdding, setIsAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const servers = state.remoteServers ?? [];

  /** @param server - New or updated registration from the form. @returns Nothing. */
  const handleSaved = (server: RemoteServerConfig): void => {
    const exists = servers.some((candidate) => candidate.id === server.id);
    updateState({
      remoteServers: exists
        ? servers.map((candidate) => (candidate.id === server.id ? server : candidate))
        : [...servers, server],
    });
    setEditingId(null);
    setIsAdding(false);
    setNotice(`${server.name} ${exists ? 'updated' : 'added'}.`);
  };

  /** @param server - Registration to remove. @returns Nothing. */
  const handleDelete = (server: RemoteServerConfig): void => {
    updateState({
      remoteServers: servers.filter((candidate) => candidate.id !== server.id),
      ...clearRemoteServerReferences(state, server.id),
    });
    if (editingId === server.id) setEditingId(null);
    setPendingDeleteId(null);
    setNotice(`${server.name} removed.`);
  };

  /** @param server - Registration whose capabilities should be re-fetched. @returns Nothing. */
  const handleRefresh = async (server: RemoteServerConfig): Promise<void> => {
    setBusyId(server.id);
    setNotice(null);
    try {
      const result = await refreshRemoteServerViaBackground(server.id);
      const capabilities = result.capabilities;
      if (!result.ok || !capabilities) {
        throw new Error(result.error ?? 'Capability refresh failed.');
      }
      updateState({
        remoteServers: servers.map((candidate) => (candidate.id === server.id
          ? { ...candidate, capabilities, capabilitiesFetchedAt: Date.now() }
          : candidate)),
      });
      setNotice(`${server.name} capabilities refreshed.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Capability refresh failed.');
    } finally {
      setBusyId(null);
    }
  };

  /** @param server - Registration used to build a complete pipeline preset. @returns Nothing. */
  const handleSavePreset = (server: RemoteServerConfig): void => {
    const preset = buildPresetFromRemoteServer(server);
    updateState({
      presets: [...(state.presets ?? []).filter((candidate) => candidate.id !== preset.id), preset],
    });
    setNotice(`Preset "${preset.name}" saved.`);
  };

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-[var(--color-ink)]">Remote GPU Servers</h3>
          <p className="text-[10px] text-[var(--color-muted)]">
            Self-hosted GPU models run as pipeline engines; local fallbacks keep pages working.
          </p>
        </div>
        <button type="button" title="Add Remote Server" disabled={servers.length >= MAX_REMOTE_SERVERS || isAdding}
          onClick={() => { setIsAdding(true); setEditingId(null); setNotice(null); }}
          className="p-1 rounded text-[var(--color-editorial)] hover:bg-[var(--color-paper)] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">
          <Plus size={16} />
        </button>
      </div>

      {notice && <p role="status" className="text-[11px] text-[var(--color-muted)]">{notice}</p>}

      {isAdding && (
        <AddRemoteServerForm onSave={handleSaved} onCancel={() => setIsAdding(false)} />
      )}

      {servers.length === 0 && !isAdding && (
        <div className="rounded-md border border-dashed border-[var(--color-dust)] p-3 text-center text-xs text-[var(--color-muted)]">
          No remote servers configured.
        </div>
      )}

      {servers.map((server) => editingId === server.id ? (
        <AddRemoteServerForm key={server.id} initialServer={server} onSave={handleSaved}
          onCancel={() => setEditingId(null)} />
      ) : (
        <div key={server.id} className="rounded-md border border-[var(--color-dust)] bg-[var(--color-paper)] p-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-xs font-semibold text-[var(--color-ink)]">{server.name}</span>
                <span className="shrink-0 rounded bg-[var(--color-vellum)] px-1 py-0.5 text-[9px] font-semibold text-[var(--color-editorial)]">
                  {server.capabilities?.gpuSummary ?? 'GPU'}
                </span>
              </div>
              <span className="block truncate font-mono text-[10px] text-[var(--color-muted)]">{displayRemoteServerHost(server.baseUrl)}</span>
            </div>
            <div className="flex shrink-0 gap-0.5">
              <button type="button" title="Edit server" onClick={() => { setEditingId(server.id); setIsAdding(false); }}
                className="p-1 text-[var(--color-muted)] hover:text-[var(--color-ink)] transition-colors cursor-pointer">
                <Pencil size={13} />
              </button>
              {pendingDeleteId === server.id ? (
                <div className="flex items-center gap-1">
                  <button type="button" title="Confirm delete server" onClick={() => handleDelete(server)}
                    className="rounded bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-rose-600 hover:bg-rose-500/20 transition-colors cursor-pointer dark:text-rose-400">
                    Confirm
                  </button>
                  <button type="button" title="Cancel delete server" onClick={() => setPendingDeleteId(null)}
                    className="rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-muted)] hover:bg-[var(--color-vellum)] transition-colors cursor-pointer">
                    Cancel
                  </button>
                </div>
              ) : (
                <button type="button" title="Delete server" onClick={() => setPendingDeleteId(server.id)}
                  className="p-1 text-[var(--color-muted)] hover:text-red-500 transition-colors cursor-pointer">
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>

          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            {STAGE_ORDER.map((stage) => (
              <span key={stage} className="rounded bg-[var(--color-vellum)] px-1 py-0.5 text-[9px] text-[var(--color-muted)]">
                {STAGE_LABELS[stage]} {server.capabilities?.[stage]?.length ?? 0}
              </span>
            ))}
            <span className={`rounded px-1 py-0.5 text-[9px] font-semibold ${
              server.fallbackToLocal
                ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                : 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
            }`}>
              {server.fallbackToLocal ? 'Local Fallback ON' : 'Fail-Loud'}
            </span>
          </div>

          <div className="mt-1.5 flex gap-1.5">
            <button type="button" disabled={busyId === server.id} onClick={() => void handleRefresh(server)}
              className="flex items-center gap-1 rounded border border-[var(--color-dust)] px-1.5 py-1 text-[10px] font-medium text-[var(--color-ink)] hover:bg-[var(--color-vellum)] transition-colors cursor-pointer disabled:opacity-50">
              <RefreshCw size={11} className={busyId === server.id ? 'animate-spin' : ''} />
              {busyId === server.id ? 'Refreshing...' : 'Refresh Capabilities'}
            </button>
            <button type="button" onClick={() => handleSavePreset(server)}
              className="rounded border border-[var(--color-dust)] px-1.5 py-1 text-[10px] font-medium text-[var(--color-editorial)] hover:bg-[var(--color-vellum)] transition-colors cursor-pointer">
              Save as Preset
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
