import { StrictMode, useState, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import '../index.css';

import EngineDropdown from './components/EngineDropdown';
import SettingsView, { type SettingsSectionId } from './components/SettingsView';
import BatchScanPanel from './components/BatchScanPanel';
import HomeActiveStackCard from './components/HomeActiveStackCard';
import HomePresetBar from './components/HomePresetBar';
import HomeLivePulse from './components/HomeLivePulse';
import HomeQuickActions from './components/HomeQuickActions';

import { Settings, Home, Power, Layers, Sun, Moon, ArrowUpRight } from 'lucide-react';

import type { PopupState } from '../shared/types';
import { DEFAULT_POPUP_STATE } from '../shared/types';
import { createDefaultPipelinePresets } from '../shared/pipelinePresets';
import { STORAGE_KEYS } from '../shared/constants';
import { isDomainDisabled, normalizeDomain } from '../shared/siteRules';

/**
 * Completes persisted popup settings and preserves nested WebGPU defaults.
 *
 * @param state - Partial state loaded from storage or a state update.
 * @returns A complete popup state.
 */
export function completePopupState(state?: Partial<PopupState>): PopupState {
  return {
    ...DEFAULT_POPUP_STATE,
    ...(state ?? {}),
    webgpuOverrides: {
      ...DEFAULT_POPUP_STATE.webgpuOverrides,
      ...(state?.webgpuOverrides ?? {}),
    },
    presets: state?.presets ?? createDefaultPipelinePresets(),
  };
}

function PopupApp() {
  const [activeTab, setActiveTab] = useState<'home' | 'batch' | 'settings'>('home');
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('pipeline');
  const [isLoaded, setIsLoaded] = useState(false);
  const [state, setState] = useState<PopupState>(DEFAULT_POPUP_STATE);
  const [currentDomain, setCurrentDomain] = useState<string | null>(null);
  const storageWriteQueue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
      chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
        if (tab?.url) {
          try {
            const url = new URL(tab.url);
            if (url.protocol === 'http:' || url.protocol === 'https:') {
              setCurrentDomain(url.hostname.toLowerCase());
            }
          } catch {}
        }
      });
    }
  }, []);

  const isCurrentDomainDisabled = currentDomain
    ? isDomainDisabled(currentDomain, state.disabledDomains)
    : false;

  /**
   * Opens Settings directly to the requested rail category.
   *
   * @param section - Optional rail section to focus.
   * @returns Nothing.
   */
  const openSettingsSection = (section?: SettingsSectionId): void => {
    if (section) setSettingsSection(section);
    setActiveTab('settings');
  };

  const handleToggleCurrentDomain = () => {
    if (!currentDomain) return;
    const currentDisabled = state.disabledDomains || [];
    const next = isCurrentDomainDisabled
      ? currentDisabled.filter((d) => normalizeDomain(d) !== currentDomain)
      : [...currentDisabled, currentDomain];
    updateState({ disabledDomains: next });
  };

  useEffect(() => {
    let isMounted = true;

    chrome.runtime.sendMessage({ type: 'GET_POPUP_STATE' }, (popupState) => {
      if (!isMounted) return;
      if (chrome.runtime.lastError) {
        console.warn('[Popup] Failed to load normalized popup state:', chrome.runtime.lastError.message);
      } else if (popupState && typeof popupState === 'object') {
        setState(completePopupState(popupState as Partial<PopupState>));
      }
      setIsLoaded(true);

      // WORKAROUND: Probe through offscreen only when hardware WebGPU capability is not
      // yet verified in cache. Popup reads cached success from chrome.storage.local (0ms)
      // to eliminate loading flash, avoiding zombie offscreen RPC stalls. Transient
      // offscreen failures or timeouts only set RAM state (never persist false). See devlog 015.
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        chrome.storage.local.get(STORAGE_KEYS.WEBGPU_SUPPORTED, (data) => {
          if (!isMounted) return;
          if (data?.[STORAGE_KEYS.WEBGPU_SUPPORTED] === true) {
            setState((prev) => ({ ...prev, webgpuSupported: true }));
            return;
          }

          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            if (isMounted) {
              console.warn('[Popup] WebGPU capability probe timed out after 3000ms. Defaulting to false in RAM.');
              setState((prev) => ({ ...prev, webgpuSupported: false }));
            }
          }, 3000);

          chrome.runtime.sendMessage(
            { type: 'CHECK_WEBGPU_SUPPORT', target: 'background', source: 'popup', request: true },
            (response) => {
              if (timedOut || !isMounted) return;
              clearTimeout(timer);
              if (chrome.runtime.lastError || response?.status !== 'success') {
                console.warn('[Popup] WebGPU support check failed:', chrome.runtime.lastError?.message || response?.error);
                setState((prev) => ({ ...prev, webgpuSupported: false }));
                return;
              }
              setState((prev) => ({ ...prev, webgpuSupported: response.supported === true }));
            },
          );
        });
      }
    });

    const handleStorageChange = (
      changes: { [key: string]: chrome.storage.StorageChange },
      areaName: string,
    ) => {
      if (areaName === 'local' && changes[STORAGE_KEYS.POPUP_STATE]?.newValue) {
        setState(completePopupState(changes[STORAGE_KEYS.POPUP_STATE].newValue as Partial<PopupState>));
      }
    };

    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener(handleStorageChange);
    }

    return () => {
      isMounted = false;
      if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
        chrome.storage.onChanged.removeListener(handleStorageChange);
      }
    };
  }, []);

  useEffect(() => {
    if (state.isDark) {
      document.documentElement.classList.add('dark');
      document.body.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
      document.body.classList.remove('dark');
    }
  }, [state.isDark]);

  /**
   * Applies an optimistic popup update and serializes complete storage writes.
   *
   * @param updates - Popup fields to update, including partial nested WebGPU overrides.
   * @returns Nothing.
   */
  const updateState = (updates: Partial<PopupState>) => {
    setState((prev) => {
      const newState = completePopupState({
        ...prev,
        ...updates,
        webgpuOverrides: {
          ...prev.webgpuOverrides,
          ...(updates.webgpuOverrides ?? {}),
        },
      });
      // WORKAROUND: Serial writes prevent two rapid toggle updates from persisting
      // independent snapshots and restoring stale GPU flags behind the live React UI.
      // Never persist webgpuSupported as false to chrome.storage.local to avoid permanent WASM fallback.
      const stateToPersist: PopupState = {
        ...newState,
        webgpuSupported: newState.webgpuSupported === true ? true : null,
      };
      storageWriteQueue.current = storageWriteQueue.current
        .catch(() => undefined)
        .then(async () => {
          await chrome.storage.local.set({ [STORAGE_KEYS.POPUP_STATE]: stateToPersist });
        })
        .catch((error) => {
          console.error('[Popup] Failed to persist popup state:', error);
        });
      return newState;
    });
  };

  if (!isLoaded) return null;

  const isDisabledView = !state.isExtensionEnabled || isCurrentDomainDisabled;

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-[var(--color-paper)] font-body text-[var(--color-ink)]">
      {/* Sticky Top Header */}
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[var(--color-dust)]/25 px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-[var(--color-accent-fill)] text-[11px] font-semibold text-white"
          >
            K
          </span>
          <h1 className="truncate font-display text-[15px] font-semibold tracking-tight text-[var(--color-ink)]">
            KomaFlow
          </h1>
          {!state.isExtensionEnabled ? (
            <span className="rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--color-muted)] bg-[var(--color-vellum)]">
              Off
            </span>
          ) : isCurrentDomainDisabled ? (
            <span className="rounded px-1.5 py-0.5 text-[11px] font-medium text-amber-500 bg-amber-500/10">
              Paused
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => updateState({ isExtensionEnabled: !state.isExtensionEnabled })}
            className="flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-[var(--color-vellum)] cursor-pointer"
            title={state.isExtensionEnabled ? 'Disable KomaFlow' : 'Enable KomaFlow'}
            aria-label={state.isExtensionEnabled ? 'Disable KomaFlow' : 'Enable KomaFlow'}
          >
            <Power
              size={16}
              strokeWidth={1.5}
              className={state.isExtensionEnabled ? 'text-[var(--color-editorial)]' : 'text-[var(--color-muted)]'}
            />
          </button>
          <button
            type="button"
            onClick={() => updateState({ isDark: !state.isDark })}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--color-muted)] transition-colors hover:bg-[var(--color-vellum)] hover:text-[var(--color-ink)] cursor-pointer"
            title={state.isDark ? 'Switch to light mode' : 'Switch to dark mode'}
            aria-label={state.isDark ? 'Switch to light mode' : 'Switch to dark mode'}
          >
            {state.isDark ? <Sun size={16} strokeWidth={1.5} /> : <Moon size={16} strokeWidth={1.5} />}
          </button>
        </div>
      </header>

      {/* Recessed Domain Status Strip */}
      {currentDomain && state.isExtensionEnabled ? (
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--color-dust)]/20 bg-[var(--color-vellum)]/70 px-4">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                isCurrentDomainDisabled ? 'bg-amber-500' : 'bg-emerald-500'
              }`}
            />
            <span
              className="truncate font-mono text-[11px] text-[var(--color-muted)]"
              title={currentDomain}
            >
              {currentDomain}
            </span>
          </div>
          <button
            type="button"
            onClick={handleToggleCurrentDomain}
            className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
              isCurrentDomainDisabled
                ? 'border-amber-500/35 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20'
                : 'border-[var(--color-dust)]/35 bg-[var(--color-paper)] text-[var(--color-muted)] hover:border-[var(--color-dust)] hover:text-[var(--color-ink)]'
            }`}
            title={isCurrentDomainDisabled ? `Resume KomaFlow on ${currentDomain}` : `Pause KomaFlow on ${currentDomain}`}
          >
            {isCurrentDomainDisabled ? 'Paused · Resume' : 'Pause site'}
          </button>
        </div>
      ) : null}

      {/* Main Content Area (Dims when disabled). The Studio action stays outside
          this wrapper: the editor is independent of the per-site content script,
          so disabling Kites must not lock the user out of it. */}
      <main
        className={`flex min-h-0 flex-1 flex-col overflow-hidden transition-opacity duration-200 ${
          isDisabledView ? 'pointer-events-none opacity-40 grayscale' : ''
        }`}
      >
        {activeTab === 'home' ? (
          <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
            <EngineDropdown state={state} updateState={updateState} />
            <HomePresetBar
              state={state}
              updateState={updateState}
              onOpenSettings={openSettingsSection}
            />
            <HomeLivePulse onOpenBatch={() => setActiveTab('batch')} />
            <HomeActiveStackCard
              state={state}
              updateState={updateState}
              onOpenSettings={openSettingsSection}
            />
            <HomeQuickActions onOpenBatch={() => setActiveTab('batch')} />
          </div>
        ) : activeTab === 'batch' ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
            <BatchScanPanel state={state} updateState={updateState} />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <SettingsView
              state={state}
              updateState={updateState}
              activeSection={settingsSection}
              onSelectSection={setSettingsSection}
            />
          </div>
        )}
      </main>

      {/* Compact Studio Launcher — always active even when site/extension is paused */}
      <div className="shrink-0 border-t border-[var(--color-dust)]/20 bg-[var(--color-paper)] px-3 py-2">
        <button
          type="button"
          onClick={() => {
            chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
          }}
          className="flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--color-ink)] text-xs font-medium text-[var(--color-paper)] transition-colors hover:bg-[var(--color-accent-fill)] hover:text-white cursor-pointer"
          title="Open manga editing studio in a new tab"
        >
          <span>Open Edit Studio</span>
          <ArrowUpRight size={14} strokeWidth={1.5} className="opacity-80" />
        </button>
      </div>

      {/* Labeled Bottom Navigation Bar */}
      <nav
        aria-label="Popup sections"
        className="grid h-12 shrink-0 grid-cols-3 gap-1 border-t border-[var(--color-dust)]/25 bg-[var(--color-vellum)] px-2 py-1.5"
      >
        <button
          type="button"
          onClick={() => setActiveTab('home')}
          aria-current={activeTab === 'home' ? 'page' : undefined}
          className={`flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
            activeTab === 'home'
              ? 'bg-[var(--color-paper)] text-[var(--color-ink)]'
              : 'text-[var(--color-muted)] hover:text-[var(--color-ink)]'
          }`}
        >
          <Home
            size={16}
            strokeWidth={1.5}
            className={activeTab === 'home' ? 'text-[var(--color-editorial)]' : ''}
          />
          <span>Home</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('batch')}
          aria-current={activeTab === 'batch' ? 'page' : undefined}
          className={`flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
            activeTab === 'batch'
              ? 'bg-[var(--color-paper)] text-[var(--color-ink)]'
              : 'text-[var(--color-muted)] hover:text-[var(--color-ink)]'
          }`}
        >
          <Layers
            size={16}
            strokeWidth={1.5}
            className={activeTab === 'batch' ? 'text-[var(--color-editorial)]' : ''}
          />
          <span>Chapter</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('settings')}
          aria-current={activeTab === 'settings' ? 'page' : undefined}
          className={`flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
            activeTab === 'settings'
              ? 'bg-[var(--color-paper)] text-[var(--color-ink)]'
              : 'text-[var(--color-muted)] hover:text-[var(--color-ink)]'
          }`}
        >
          <Settings
            size={16}
            strokeWidth={1.5}
            className={activeTab === 'settings' ? 'text-[var(--color-editorial)]' : ''}
          />
          <span>Settings</span>
        </button>
      </nav>
    </div>
  );
}

const container = document.getElementById('root')!;
let root = (container as any)._reactRoot;
if (!root) {
  root = createRoot(container);
  (container as any)._reactRoot = root;
}

root.render(
  <StrictMode>
    <PopupApp />
  </StrictMode>,
);
