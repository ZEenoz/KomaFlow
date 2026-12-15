import { useState } from 'react';
import type { PopupState, HistoryRetentionPeriod } from '../../shared/types';
import { DEFAULT_POPUP_STATE } from '../../shared/types';
import { DEFAULT_SFX_POLICY, SFX_POLICIES, type SfxPolicyId } from '../../shared/sfx/sfxPolicy';
import { MAX_BATCH_QUEUE_CAPACITY } from '../../shared/constants';
import {
  KeyRound,
  Network,
  BookOpen,
  Globe,
  MessageSquare,
  Pencil,
} from 'lucide-react';
import GlossaryPanel from './GlossaryPanel';
import CustomPromptPanel from './CustomPromptPanel';
import SiteRulesPanel from './SiteRulesPanel';
import ReadingShortcutsHelp from './ReadingShortcutsHelp';
import ApiManagerPanel from './ApiManagerPanel';
import RemoteServersPanel from './RemoteServersPanel';
import FallbackConfigPanel from './FallbackConfigPanel';
import EngineSelectionPanel from './EngineSelectionPanel';
import GpuAccelerationPanel from './GpuAccelerationPanel';
import { AccountCard } from './AccountCard';
import HelpTooltip from './HelpTooltip';

/** Canonical sub-tab identifiers for Idea 1 Settings navigation. */
export type SettingsSectionId = 'pipeline' | 'type' | 'reading' | 'system';

interface SettingsViewProps {
  state: PopupState;
  updateState: (updates: Partial<PopupState>) => void;
  /** Optional externally controlled active sub-tab (used by Home deep-links). */
  activeSection?: SettingsSectionId;
  /** Optional callback when the user switches sub-tabs. */
  onSelectSection?: (section: SettingsSectionId) => void;
}

const SETTINGS_SUB_TABS: ReadonlyArray<{ id: SettingsSectionId; label: string }> = [
  { id: 'pipeline', label: 'Pipeline' },
  { id: 'type', label: 'Type' },
  { id: 'reading', label: 'Reading' },
  { id: 'system', label: 'System' },
];

/**
 * Hover-only "?" hint matching the engine panel tooltip pattern; keeps long
 * descriptions out of the popup flow. Content stays in the DOM for screen readers.
 *
 * @param props - Optional id for aria-describedby wiring plus the hint content.
 * @returns The rendered help icon with its tooltip.
 */
function FieldHint({ id, children }: { id?: string; children: React.ReactNode }) {
  return <HelpTooltip id={id} content={children} size="sm" />;
}

/**
 * Renders Settings organized into Idea 1's 4 focused sub-tabs (`Pipeline`, `Type`, `Reading`, `System`).
 *
 * @param props - Live popup state, updater, and optional sub-tab controls.
 * @returns The tabbed settings view.
 */
export default function SettingsView({
  state,
  updateState,
  activeSection,
  onSelectSection,
}: SettingsViewProps) {
  const [internalSection, setInternalSection] = useState<SettingsSectionId>('pipeline');
  const [showApiManager, setShowApiManager] = useState(false);
  const [showFallbackConfig, setShowFallbackConfig] = useState(false);
  const [showGlossary, setShowGlossary] = useState(false);
  const [showCustomPrompt, setShowCustomPrompt] = useState(false);
  const [showSiteRules, setShowSiteRules] = useState(false);

  const currentSection = activeSection ?? internalSection;
  const selectSection = (section: SettingsSectionId): void => {
    setInternalSection(section);
    onSelectSection?.(section);
  };

  const concurrency = Math.min(5, Math.max(1, state.concurrency));
  const glossaryCount = state.glossaryEntries?.length ?? 0;
  const customApiCount = state.customApis?.length ?? 0;
  const fallbackCount = state.fallbackChain?.length ?? 0;
  const disabledDomainCount = state.disabledDomains?.length ?? 0;
  const hasCustomPrompt = Boolean(state.customPrompt?.trim());

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Pinned 4-tab Category Switcher */}
      <div className="shrink-0 px-4 pt-3 pb-2">
        <div
          role="tablist"
          aria-label="Settings categories"
          className="grid grid-cols-4 gap-0.5 rounded-lg border border-[var(--color-dust)]/25 bg-[var(--color-vellum)] p-0.5"
        >
          {SETTINGS_SUB_TABS.map((tab) => {
            const isActive = currentSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => selectSection(tab.id)}
                className={`h-7 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                  isActive
                    ? 'bg-[var(--color-paper)] text-[var(--color-ink)]'
                    : 'text-[var(--color-muted)] hover:text-[var(--color-ink)]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable Active Tab Content */}
      <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4 pt-1">
        {currentSection === 'pipeline' ? (
          <EngineSelectionPanel state={state} updateState={updateState} section="engines" />
        ) : null}

        {currentSection === 'type' ? (
          <div className="flex flex-col gap-3">
            <EngineSelectionPanel state={state} updateState={updateState} section="font" />

            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <label htmlFor="sfx-policy" className="text-xs font-medium text-[var(--color-ink)]">
                    Sound Effects
                  </label>
                  <FieldHint id="sfx-policy-description">
                    {SFX_POLICIES.find((policy) => policy.id === (state.sfxPolicy ?? DEFAULT_SFX_POLICY))?.description}
                  </FieldHint>
                </div>
                <select
                  id="sfx-policy"
                  aria-describedby="sfx-policy-description"
                  value={state.sfxPolicy ?? DEFAULT_SFX_POLICY}
                  onChange={(e) => updateState({ sfxPolicy: e.target.value as SfxPolicyId })}
                  className="h-8 rounded-lg border border-[var(--color-dust)]/45 bg-[var(--color-paper)] px-2 text-xs font-medium text-[var(--color-ink)] focus:border-[var(--color-editorial)] focus:outline-none cursor-pointer"
                >
                  {SFX_POLICIES.map((policy) => (
                    <option key={policy.id} value={policy.id}>
                      {policy.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        ) : null}

        {currentSection === 'reading' ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-3 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-3">
              {/* Manual Selection Method */}
              <div className="flex flex-col gap-2">
                <span className="block text-xs font-medium text-[var(--color-ink)]">
                  Manual Selection Method
                </span>
                <div className="flex rounded-lg border border-[var(--color-dust)]/35 bg-[var(--color-paper)]/60 p-0.5">
                  <button
                    type="button"
                    onClick={() => updateState({ manualMode: 'hover' })}
                    className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                      state.manualMode === 'hover'
                        ? 'bg-[var(--color-paper)] text-[var(--color-ink)]'
                        : 'text-[var(--color-muted)] hover:text-[var(--color-ink)]'
                    }`}
                  >
                    Hover
                  </button>
                  <button
                    type="button"
                    onClick={() => updateState({ manualMode: 'persistent' })}
                    className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                      state.manualMode === 'persistent'
                        ? 'bg-[var(--color-paper)] text-[var(--color-ink)]'
                        : 'text-[var(--color-muted)] hover:text-[var(--color-ink)]'
                    }`}
                  >
                    Persistent
                  </button>
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--color-muted)]">
                  {state.manualMode === 'hover'
                    ? 'Translate button appears when hovering over images'
                    : 'Translate button is pinned to every detectable image'}
                </p>
              </div>

              {/* History Retention */}
              <div className="flex items-center justify-between gap-2 border-t border-[var(--color-dust)]/20 pt-2.5">
                <div className="flex items-center gap-1.5">
                  <label htmlFor="history-retention" className="text-xs font-medium text-[var(--color-ink)]">
                    Auto-delete History
                  </label>
                  <FieldHint id="history-retention-description">
                    {state.historyRetention === 'never'
                      ? 'Auto-delete is disabled. History is kept until you delete it manually.'
                      : 'Deletes inactive job records and their cached images and text older than the selected window. Queued, downloading, and processing jobs are kept.'}
                  </FieldHint>
                </div>
                <select
                  id="history-retention"
                  aria-describedby="history-retention-description"
                  value={state.historyRetention ?? DEFAULT_POPUP_STATE.historyRetention}
                  onChange={(e) => updateState({ historyRetention: e.target.value as HistoryRetentionPeriod })}
                  className="h-8 rounded-lg border border-[var(--color-dust)]/45 bg-[var(--color-paper)] px-2 text-xs font-medium text-[var(--color-ink)] focus:border-[var(--color-editorial)] focus:outline-none cursor-pointer"
                >
                  <option value="1day">1 day</option>
                  <option value="1week">1 week (Default)</option>
                  <option value="1month">1 month</option>
                  <option value="never">Never</option>
                </select>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              {!showGlossary ? (
                <button
                  type="button"
                  onClick={() => setShowGlossary(true)}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-2.5 text-left transition-colors hover:border-[var(--color-editorial)]/60 cursor-pointer"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <BookOpen size={15} strokeWidth={1.5} className="shrink-0 text-[var(--color-muted)]" />
                    <div className="min-w-0">
                      <span className="block truncate text-xs font-medium text-[var(--color-ink)]">
                        Name Dictionary
                      </span>
                      <span className="block font-mono text-[10px] tabular-nums text-[var(--color-muted)]">
                        {state.glossaryEnabled ? `On · ${glossaryCount} terms` : `Off · ${glossaryCount} terms`}
                      </span>
                    </div>
                  </div>
                  <Pencil size={14} strokeWidth={1.5} className="shrink-0 text-[var(--color-editorial)]" aria-hidden="true" />
                </button>
              ) : (
                <GlossaryPanel
                  glossaryEnabled={state.glossaryEnabled ?? false}
                  glossaryEntries={state.glossaryEntries ?? []}
                  updateState={updateState}
                  onClose={() => setShowGlossary(false)}
                />
              )}

              {!showCustomPrompt ? (
                <button
                  type="button"
                  onClick={() => setShowCustomPrompt(true)}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-2.5 text-left transition-colors hover:border-[var(--color-editorial)]/60 cursor-pointer"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <MessageSquare size={15} strokeWidth={1.5} className="shrink-0 text-[var(--color-muted)]" />
                    <div className="min-w-0">
                      <span className="block truncate text-xs font-medium text-[var(--color-ink)]">
                        Custom Prompt
                      </span>
                      <span className="block font-mono text-[10px] text-[var(--color-muted)]">
                        {hasCustomPrompt ? 'Active' : 'Default'}
                      </span>
                    </div>
                  </div>
                  <Pencil size={14} strokeWidth={1.5} className="shrink-0 text-[var(--color-editorial)]" aria-hidden="true" />
                </button>
              ) : (
                <CustomPromptPanel
                  customPrompt={state.customPrompt ?? ''}
                  updateState={updateState}
                  onClose={() => setShowCustomPrompt(false)}
                />
              )}

              {!showSiteRules ? (
                <button
                  type="button"
                  onClick={() => setShowSiteRules(true)}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-2.5 text-left transition-colors hover:border-[var(--color-editorial)]/60 cursor-pointer"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Globe size={15} strokeWidth={1.5} className="shrink-0 text-[var(--color-muted)]" />
                    <div className="min-w-0">
                      <span className="block truncate text-xs font-medium text-[var(--color-ink)]">
                        Site Rules & Domains
                      </span>
                      <span className="block font-mono text-[10px] tabular-nums text-[var(--color-muted)]">
                        {disabledDomainCount > 0 ? `${disabledDomainCount} paused` : 'All sites active'}
                      </span>
                    </div>
                  </div>
                  <Pencil size={14} strokeWidth={1.5} className="shrink-0 text-[var(--color-editorial)]" aria-hidden="true" />
                </button>
              ) : (
                <SiteRulesPanel
                  state={state}
                  updateState={updateState}
                  onClose={() => setShowSiteRules(false)}
                />
              )}
            </div>

            <ReadingShortcutsHelp />
          </div>
        ) : null}

        {currentSection === 'system' ? (
          <div className="flex flex-col gap-3">
            <AccountCard
              userAccount={state.userAccount}
              onAccountChange={(account) => {
                if (!account && state.activeEngineId === 'cloudflare-translate') {
                  updateState({
                    userAccount: undefined,
                    activeEngineId: DEFAULT_POPUP_STATE.activeEngineId,
                    fallbackChain: (state.fallbackChain ?? []).filter((id) => id !== 'cloudflare-translate'),
                  });
                } else {
                  updateState({ userAccount: account });
                }
              }}
            />

            <GpuAccelerationPanel state={state} updateState={updateState} />

            <RemoteServersPanel state={state} updateState={updateState} />

            {/* Max Queue Capacity Slider */}
            <div className="flex flex-col gap-2 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium text-[var(--color-ink)]">
                    Max Queue Capacity
                  </span>
                  <FieldHint>
                    Maximum images waiting in the single-image queue (hover button, auto-translate,
                    Crop &amp; Translate). Translate Page batches queue up to {MAX_BATCH_QUEUE_CAPACITY} pages.
                    Processed sequentially for GPU stability.
                  </FieldHint>
                </div>
                <span className="font-mono text-xs font-semibold tabular-nums text-[var(--color-editorial)]">
                  {state.concurrency}
                </span>
              </div>
              <input
                type="range"
                min="1"
                max="5"
                value={concurrency}
                onChange={(e) => updateState({ concurrency: parseInt(e.target.value, 10) })}
                className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-[var(--color-paper)] accent-[var(--color-editorial)]"
              />
              <div className="flex justify-between font-mono text-[10px] tabular-nums text-[var(--color-muted)]">
                <span>1</span>
                <span>5</span>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              {!showApiManager ? (
                <button
                  type="button"
                  onClick={() => setShowApiManager(true)}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-2.5 text-left transition-colors hover:border-[var(--color-editorial)]/60 cursor-pointer"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <KeyRound size={15} strokeWidth={1.5} className="shrink-0 text-[var(--color-muted)]" />
                    <div className="min-w-0">
                      <span className="block truncate text-xs font-medium text-[var(--color-ink)]">
                        Manage Custom APIs
                      </span>
                      <span className="block font-mono text-[10px] tabular-nums text-[var(--color-muted)]">
                        {customApiCount > 0 ? `${customApiCount} saved` : 'None saved'}
                      </span>
                    </div>
                  </div>
                  <Pencil size={14} strokeWidth={1.5} className="shrink-0 text-[var(--color-editorial)]" aria-hidden="true" />
                </button>
              ) : (
                <ApiManagerPanel
                  state={state}
                  updateState={updateState}
                  onClose={() => setShowApiManager(false)}
                />
              )}

              {!showFallbackConfig ? (
                <button
                  type="button"
                  onClick={() => setShowFallbackConfig(true)}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-2.5 text-left transition-colors hover:border-[var(--color-editorial)]/60 cursor-pointer"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Network size={15} strokeWidth={1.5} className="shrink-0 text-[var(--color-muted)]" />
                    <div className="min-w-0">
                      <span className="block truncate text-xs font-medium text-[var(--color-ink)]">
                        Configure Fallback Chain
                      </span>
                      <span className="block font-mono text-[10px] tabular-nums text-[var(--color-muted)]">
                        {fallbackCount > 0 ? `${fallbackCount} fallback steps` : 'Single engine'}
                      </span>
                    </div>
                  </div>
                  <Pencil size={14} strokeWidth={1.5} className="shrink-0 text-[var(--color-editorial)]" aria-hidden="true" />
                </button>
              ) : (
                <FallbackConfigPanel
                  state={state}
                  updateState={updateState}
                  onClose={() => setShowFallbackConfig(false)}
                />
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
