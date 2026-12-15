import { ChevronRight } from 'lucide-react';
import type { PopupState } from '../../shared/types';
import { BUBBLE_MODE_OPTIONS } from '../../shared/bubbleModes';
import { COLOR_TIER_CATALOG } from '../../shared/colorTiers';
import { INPAINT_TIER_CATALOG } from '../../shared/inpaintTiers';
import { DEFAULT_OCR_TIER_ID, OCR_TIER_CATALOG } from '../../shared/ocrTiers';
import {
  CLOUD_ENGINE_ID,
  formatCloudQuota,
  useHomeModelCatalog,
} from '../services/homeModelCatalog';

type SettingsSection = 'pipeline' | 'type' | 'reading' | 'system';

interface HomeActiveStackCardProps {
  state: PopupState;
  updateState: (updates: Partial<PopupState>) => void;
  onOpenSettings: (section?: SettingsSection) => void;
}

interface PipelineRowProps {
  label: string;
  value: string;
  onClick: () => void;
}

/**
 * Renders one aligned pipeline summary row that jumps straight to its Settings rail section.
 *
 * @param props - Row key, current active label, and Settings navigation handler.
 * @returns The interactive pipeline row button.
 */
function PipelineRow({ label, value, onClick }: PipelineRowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={`${label} · ${value} — open in Settings`}
      className="flex h-8 w-full items-center justify-between gap-2 rounded-lg px-2 text-left transition-colors hover:bg-[var(--color-paper)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-editorial)] cursor-pointer"
    >
      <span className="shrink-0 text-xs text-[var(--color-muted)]">{`${label} · `}</span>
      <span className="flex min-w-0 items-center gap-1 text-xs font-medium text-[var(--color-ink)]">
        <span className="truncate">{value}</span>
        <ChevronRight size={13} strokeWidth={1.5} className="shrink-0 text-[var(--color-muted)]" />
      </span>
    </button>
  );
}

/**
 * Shows the active translation pipeline and lets the user switch engines or jump to a Settings section.
 *
 * @param props - Live popup state, its updater, and the Settings navigation callback.
 * @returns The active-pipeline card.
 */
export default function HomeActiveStackCard({
  state,
  updateState,
  onOpenSettings,
}: HomeActiveStackCardProps) {
  const { engines } = useHomeModelCatalog(state);
  const cloudQuota = formatCloudQuota(state.userAccount?.quotaRemaining);
  const isCloudActive = state.activeEngineId === CLOUD_ENGINE_ID;

  const selectable = engines.filter((engine) => engine.kind !== 'local' || engine.isDownloaded);
  if (!selectable.some((engine) => engine.id === state.activeEngineId)) {
    const current = engines.find((engine) => engine.id === state.activeEngineId);
    const isSignedOutCloud = state.activeEngineId === CLOUD_ENGINE_ID;
    selectable.push(
      current ?? {
        id: state.activeEngineId,
        name: isSignedOutCloud ? 'Cloud Shared Pool (sign in)' : state.activeEngineId,
        kind: isSignedOutCloud ? 'cloud' : 'local',
        isDownloaded: isSignedOutCloud,
      },
    );
  }

  const ocrLabel = OCR_TIER_CATALOG.find(
    (tier) => tier.id === (state.activeOcrId || DEFAULT_OCR_TIER_ID),
  )?.name ?? state.activeOcrId;
  const inpaintLabel = INPAINT_TIER_CATALOG.find(
    (tier) => tier.id === state.activeInpaintId,
  )?.name ?? state.activeInpaintId;
  const bubbleLabel = BUBBLE_MODE_OPTIONS.find(
    (mode) => mode.id === state.bubbleMode,
  )?.shortName ?? state.bubbleMode;
  const colorId = state.activeColorId ?? 'none';
  const colorLabel = COLOR_TIER_CATALOG.find((tier) => tier.id === colorId)?.name;
  const gpuLabel = state.webgpuSupported === true ? 'WebGPU' : 'WASM';

  return (
    <section
      aria-label="Active translation stack"
      className="flex flex-col gap-2.5 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[13px] font-medium text-[var(--color-ink)]">Active pipeline</h2>
        <div className="flex items-center gap-1.5">
          {isCloudActive ? (
            <span className="rounded-md border border-[var(--color-editorial)]/30 bg-[var(--color-editorial)]/10 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-[var(--color-editorial)]">
              {cloudQuota} left
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => onOpenSettings('system')}
            className="rounded-md border border-[var(--color-dust)]/35 bg-[var(--color-paper)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--color-muted)] transition-colors hover:border-[var(--color-editorial)]/60 hover:text-[var(--color-ink)] cursor-pointer"
          >
            {gpuLabel}
          </button>
        </div>
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-xs text-[var(--color-muted)]">Translate engine</span>
        <select
          aria-label="Translate Engine"
          value={state.activeEngineId}
          onChange={(event) => updateState({ activeEngineId: event.target.value })}
          className="h-9 w-full rounded-lg border border-[var(--color-dust)]/45 bg-[var(--color-paper)] px-2.5 text-xs font-medium text-[var(--color-ink)] transition-colors hover:border-[var(--color-editorial)]/60 focus:border-[var(--color-editorial)] focus:outline-none cursor-pointer"
        >
          {selectable.map((engine) => (
            <option key={engine.id} value={engine.id}>
              {engine.kind === 'cloud' && state.userAccount?.signedIn
                ? `${engine.name} · ${cloudQuota}`
                : engine.name}
              {engine.kind === 'local' && !engine.isDownloaded ? ' · Not downloaded' : ''}
            </option>
          ))}
        </select>
      </label>

      <div className="flex flex-col gap-0.5 border-t border-[var(--color-dust)]/20 pt-2">
        <PipelineRow label="OCR" value={ocrLabel} onClick={() => onOpenSettings('pipeline')} />
        <PipelineRow label="Inpaint" value={inpaintLabel} onClick={() => onOpenSettings('pipeline')} />
        <PipelineRow label="Layout" value={bubbleLabel} onClick={() => onOpenSettings('pipeline')} />
        {colorId !== 'none' ? (
          <PipelineRow
            label="Color"
            value={colorLabel ?? colorId}
            onClick={() => onOpenSettings('pipeline')}
          />
        ) : null}
      </div>
    </section>
  );
}
