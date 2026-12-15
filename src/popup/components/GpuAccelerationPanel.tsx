import { useState, useEffect } from 'react';
import { ChevronDown } from 'lucide-react';
import type { PopupState } from '../../shared/types';
import { ModelRegistry } from '../services/ModelRegistry';
import type { Engine } from './EngineSelectionPanel';
import HelpTooltip from './HelpTooltip';

interface GpuAccelerationPanelProps {
  state: PopupState;
  updateState: (updates: Partial<PopupState>) => void;
}

const INPAINT_VRAM_MAP: Record<string, string> = {
  none: 'None • 0 MB',
  simple: 'Simple Fill • 0 MB',
  telea: 'Telea Diffusion • 0 MB',
  aotgan: 'AOT-GAN • ~50 MB',
  'lama-manga': 'LaMa Manga • ~200 MB',
};

const BUBBLE_VRAM_MAP: Record<string, string> = {
  off: 'Disabled • 0 MB',
  heuristic: 'Heuristic • 0 MB',
  neural: 'YOLO Bubble • ~15 MB',
};

/**
 * Renders WebGPU hardware acceleration master control and per-pipeline VRAM toggles.
 *
 * @param props - Live popup state and state updater.
 * @returns The GPU acceleration settings panel.
 */
export default function GpuAccelerationPanel({ state, updateState }: GpuAccelerationPanelProps) {
  const [showWebGpuConfig, setShowWebGpuConfig] = useState(false);
  const [engines, setEngines] = useState<Engine[]>([]);

  useEffect(() => {
    ModelRegistry.getAvailableEngines().then(setEngines);
  }, []);

  const activeEngine = engines.find((e) => e.id === state.activeEngineId);
  const translationVramText = activeEngine
    ? `${activeEngine.name} • ${activeEngine.vramEstimate || '0 MB'}`
    : 'Google Translate • 0 MB';
  const inpaintVramText = INPAINT_VRAM_MAP[state.activeInpaintId] || 'Inpaint Engine • ~50 MB';
  const bubbleVramText = BUBBLE_VRAM_MAP[state.bubbleMode ?? 'off'] || 'Disabled • 0 MB';

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <span className="text-sm font-medium text-[var(--color-ink)]">GPU Acceleration</span>
        <HelpTooltip
          size="md"
          content="Run models locally on your graphics card for faster inference. Turn off specific pipelines below if memory is limited."
        />
      </div>

      <div className="relative">
        {/* Master Switch Box */}
        <div
          onClick={() => {
            if (state.webgpuSupported === true && state.webgpuMaster) {
              setShowWebGpuConfig(!showWebGpuConfig);
            }
          }}
          className={`w-full flex items-center justify-between p-2.5 bg-[var(--color-vellum)] border transition-colors ${
            state.webgpuSupported === true && state.webgpuMaster
              ? 'border-[var(--color-dust)]/45 cursor-pointer hover:border-[var(--color-editorial)]/60'
              : 'border-[var(--color-dust)]/30'
          } rounded-xl`}
        >
          <div className="flex items-center gap-2">
            <span
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium whitespace-nowrap shrink-0 ${
                state.webgpuSupported === true
                  ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                  : state.webgpuSupported === false
                    ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
                    : 'bg-[var(--color-paper)] text-[var(--color-muted)]'
              }`}
            >
              {state.webgpuSupported === true
                ? 'Supported'
                : state.webgpuSupported === false
                  ? 'Unsupported'
                  : 'Checking…'}
            </span>

            {state.webgpuSupported !== null && (
              <button
                type="button"
                onClick={async (e) => {
                  e.stopPropagation();
                  updateState({ webgpuSupported: null });
                  let timedOut = false;
                  const timer = setTimeout(() => {
                    timedOut = true;
                    console.warn('[GpuAccelerationPanel] WebGPU re-check timed out after 3000ms.');
                    updateState({ webgpuSupported: false });
                  }, 3000);
                  chrome.runtime.sendMessage(
                    {
                      type: 'CHECK_WEBGPU_SUPPORT',
                      target: 'background',
                      source: 'popup',
                      request: true,
                      payload: { force: true },
                    },
                    (response) => {
                      if (timedOut) return;
                      clearTimeout(timer);
                      if (chrome.runtime.lastError || response?.status !== 'success') {
                        console.error(
                          '[GpuAccelerationPanel] WebGPU re-check failed:',
                          chrome.runtime.lastError?.message || response?.error,
                        );
                        updateState({ webgpuSupported: false });
                        return;
                      }
                      updateState({ webgpuSupported: response.supported === true });
                    },
                  );
                }}
                className="rounded-md border border-[var(--color-dust)]/40 bg-[var(--color-paper)] px-2 py-0.5 text-[10px] font-medium text-[var(--color-muted)] transition-colors hover:border-[var(--color-ink)] hover:text-[var(--color-ink)] cursor-pointer"
              >
                Re-check
              </button>
            )}
          </div>

          <div className="flex items-center gap-3">
            {state.webgpuSupported === true && state.webgpuMaster && (
              <ChevronDown
                size={16}
                strokeWidth={1.5}
                className={`text-[var(--color-muted)] transition-transform duration-200 ${
                  showWebGpuConfig ? 'rotate-180' : ''
                }`}
              />
            )}

            <div onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                onClick={() => {
                  if (state.webgpuSupported === true) {
                    const nextMaster = !state.webgpuMaster;
                    updateState({ webgpuMaster: nextMaster });
                    setShowWebGpuConfig(nextMaster);
                  }
                }}
                disabled={state.webgpuSupported !== true}
                className="kites-switch kites-switch-md"
                data-state={state.webgpuMaster && state.webgpuSupported === true ? 'checked' : 'unchecked'}
                data-disabled={state.webgpuSupported !== true ? 'true' : 'false'}
              >
                <span className="sr-only">Toggle WebGPU Master</span>
                <span className="kites-switch-thumb" />
              </button>
            </div>
          </div>
        </div>

        {/* Granular Child Toggles */}
        {showWebGpuConfig && state.webgpuSupported === true && state.webgpuMaster && (
          <div className="mt-2 flex flex-col gap-1 overflow-hidden rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-1.5">
            <div className="flex items-center justify-between rounded-lg p-2 transition-colors hover:bg-[var(--color-paper)]">
              <div className="flex min-w-0 flex-col text-left">
                <span className="text-xs font-medium text-[var(--color-ink)]">Translation</span>
                <span className="truncate font-mono text-[10px] text-[var(--color-muted)]">
                  {translationVramText}
                </span>
              </div>
              <button
                type="button"
                onClick={() =>
                  updateState({
                    webgpuOverrides: {
                      ...state.webgpuOverrides,
                      llm: !(state.webgpuOverrides?.llm !== false),
                    },
                  })
                }
                className="kites-switch kites-switch-sm shrink-0"
                data-state={state.webgpuOverrides?.llm !== false ? 'checked' : 'unchecked'}
              >
                <span className="kites-switch-thumb" />
              </button>
            </div>

            <div className="flex items-center justify-between rounded-lg p-2 transition-colors hover:bg-[var(--color-paper)]">
              <div className="flex min-w-0 flex-col text-left">
                <span className="text-xs font-medium text-[var(--color-ink)]">Image Cleaning</span>
                <span className="truncate font-mono text-[10px] text-[var(--color-muted)]">
                  {inpaintVramText}
                </span>
              </div>
              <button
                type="button"
                onClick={() =>
                  updateState({
                    webgpuOverrides: {
                      ...state.webgpuOverrides,
                      inpaint: !(state.webgpuOverrides?.inpaint !== false),
                    },
                  })
                }
                className="kites-switch kites-switch-sm shrink-0"
                data-state={state.webgpuOverrides?.inpaint !== false ? 'checked' : 'unchecked'}
              >
                <span className="kites-switch-thumb" />
              </button>
            </div>

            <div className="flex items-center justify-between rounded-lg p-2 transition-colors hover:bg-[var(--color-paper)]">
              <div className="flex min-w-0 flex-col text-left">
                <span className="text-xs font-medium text-[var(--color-ink)]">Text Detection</span>
                <span className="truncate font-mono text-[10px] text-[var(--color-muted)]">
                  PaddleOCR • ~30 MB
                </span>
              </div>
              <button
                type="button"
                onClick={() =>
                  updateState({
                    webgpuOverrides: {
                      ...state.webgpuOverrides,
                      ocr: !(state.webgpuOverrides?.ocr !== false),
                    },
                  })
                }
                className="kites-switch kites-switch-sm shrink-0"
                data-state={state.webgpuOverrides?.ocr !== false ? 'checked' : 'unchecked'}
              >
                <span className="kites-switch-thumb" />
              </button>
            </div>

            <div className="flex items-center justify-between rounded-lg p-2 transition-colors hover:bg-[var(--color-paper)]">
              <div className="flex min-w-0 flex-col text-left">
                <span className="text-xs font-medium text-[var(--color-ink)]">Bubble Detection</span>
                <span className="truncate font-mono text-[10px] text-[var(--color-muted)]">
                  {bubbleVramText}
                </span>
              </div>
              <button
                type="button"
                onClick={() =>
                  updateState({
                    webgpuOverrides: {
                      ...state.webgpuOverrides,
                      bubble: !(state.webgpuOverrides?.bubble !== false),
                    },
                  })
                }
                className="kites-switch kites-switch-sm shrink-0"
                data-state={state.webgpuOverrides?.bubble !== false ? 'checked' : 'unchecked'}
              >
                <span className="kites-switch-thumb" />
              </button>
            </div>

            <div className="flex items-center justify-between rounded-lg p-2 transition-colors hover:bg-[var(--color-paper)]">
              <div className="flex min-w-0 flex-col text-left">
                <span className="text-xs font-medium text-[var(--color-ink)]">Colorization</span>
                <span className="truncate font-mono text-[10px] text-[var(--color-muted)]">
                  {state.activeColorId === 'manga-colorization-v2'
                    ? 'Manga Colorizer • ~150 MB'
                    : 'Disabled • 0 MB'}
                </span>
              </div>
              <button
                type="button"
                onClick={() =>
                  updateState({
                    webgpuOverrides: {
                      ...state.webgpuOverrides,
                      color: !(state.webgpuOverrides?.color !== false),
                    },
                  })
                }
                className="kites-switch kites-switch-sm shrink-0"
                data-state={state.webgpuOverrides?.color !== false ? 'checked' : 'unchecked'}
              >
                <span className="kites-switch-thumb" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
