import { AlertTriangle } from 'lucide-react';
import type { PopupState } from '../../shared/types';
import AutoTranslateControl from './AutoTranslateControl';
import { isWebLlmModel, isLlmGpuAvailable } from '../../shared/utils/hardwareUtils';
export type { Engine } from './EngineSelectionPanel';

interface EngineDropdownProps {
  state: PopupState;
  updateState: (updates: Partial<PopupState>) => void;
}

/**
 * Renders the Home translation controls plus a reactive GPU warning when a local WebLLM needs WebGPU.
 *
 * @param props - Live popup state and state updater.
 * @returns The top Home control section.
 */
export default function EngineDropdown({ state, updateState }: EngineDropdownProps) {
  const isSelectedWebLlm = isWebLlmModel(state.activeEngineId);
  const isGpuReady = isLlmGpuAvailable(state);
  const showGpuWarning = isSelectedWebLlm && !isGpuReady;

  return (
    <div className="flex flex-col gap-3">
      {showGpuWarning && (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400"
        >
          <div className="flex items-center gap-2 font-medium">
            <AlertTriangle size={15} strokeWidth={1.5} className="shrink-0" />
            <span>GPU acceleration is off for active model</span>
          </div>
          <p className="text-[11px] leading-relaxed text-[var(--color-ink)] opacity-85">
            The selected model ({state.activeEngineId}) requires WebGPU to run.
          </p>
          <div className="flex items-center gap-2 pt-0.5">
            <button
              type="button"
              onClick={() => {
                updateState({
                  webgpuMaster: true,
                  webgpuOverrides: {
                    ...state.webgpuOverrides,
                    llm: true,
                  },
                });
              }}
              className="h-7 rounded-lg bg-amber-500 px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-amber-600 cursor-pointer"
            >
              Enable GPU
            </button>
            <button
              type="button"
              onClick={() => updateState({ activeEngineId: 'gg-translate' })}
              className="h-7 rounded-lg border border-[var(--color-dust)]/45 bg-[var(--color-paper)] px-2.5 text-[11px] font-medium text-[var(--color-ink)] transition-colors hover:border-[var(--color-editorial)] cursor-pointer"
            >
              Use Google Translate
            </button>
          </div>
        </div>
      )}

      <AutoTranslateControl state={state} updateState={updateState} />
    </div>
  );
}
