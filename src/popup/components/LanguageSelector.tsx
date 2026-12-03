import type { PopupState } from '../../shared/types';
import { LANGUAGES } from '../../shared/utils/LanguageRegistry';
import { ArrowLeftRight } from 'lucide-react';

interface LanguageSelectorProps {
  state: PopupState;
  updateState: (updates: Partial<PopupState>) => void;
  compact?: boolean;
}

/**
 * Renders the source and target language selectors with a one-click language swap control.
 *
 * @param props - Live popup state, state updater, and optional compact layout toggle.
 * @returns The language pair selector row.
 */
export default function LanguageSelector({
  state,
  updateState,
  compact = false,
}: LanguageSelectorProps) {
  /**
   * Swaps source and target languages while keeping auto-detect out of the target field.
   *
   * @returns Nothing.
   */
  const handleSwapLanguages = (): void => {
    const nextSource = state.targetLang;
    const nextTarget = state.sourceLang === 'auto' ? 'ja' : state.sourceLang;
    updateState({ sourceLang: nextSource, targetLang: nextTarget });
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2">
      <div className="flex min-w-0 flex-col gap-1">
        {!compact ? (
          <label
            htmlFor="popup-source-lang"
            className="text-xs font-medium text-[var(--color-muted)]"
          >
            Source
          </label>
        ) : null}
        <select
          id="popup-source-lang"
          aria-label="Source language"
          value={state.sourceLang}
          onChange={(e) => updateState({ sourceLang: e.target.value })}
          className="h-8 w-full min-w-0 rounded-lg border border-[var(--color-dust)]/45 bg-[var(--color-paper)] px-2 text-xs font-medium text-[var(--color-ink)] transition-colors hover:border-[var(--color-editorial)]/60 focus:border-[var(--color-editorial)] focus:outline-none cursor-pointer"
        >
          {LANGUAGES.map((lang) => (
            <option key={`src-${lang.id}`} value={lang.id}>
              {lang.name}
            </option>
          ))}
        </select>
      </div>

      <button
        type="button"
        onClick={handleSwapLanguages}
        title="Swap source and target languages"
        aria-label="Swap languages"
        className="flex h-8 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--color-dust)]/35 bg-[var(--color-paper)] text-[var(--color-muted)] transition-colors hover:border-[var(--color-editorial)]/60 hover:text-[var(--color-ink)] cursor-pointer"
      >
        <ArrowLeftRight size={14} strokeWidth={1.5} />
      </button>

      <div className="flex min-w-0 flex-col gap-1">
        {!compact ? (
          <label
            htmlFor="popup-target-lang"
            className="text-xs font-medium text-[var(--color-muted)]"
          >
            Target
          </label>
        ) : null}
        <select
          id="popup-target-lang"
          aria-label="Target language"
          value={state.targetLang}
          onChange={(e) => updateState({ targetLang: e.target.value })}
          className="h-8 w-full min-w-0 rounded-lg border border-[var(--color-dust)]/45 bg-[var(--color-paper)] px-2 text-xs font-medium text-[var(--color-ink)] transition-colors hover:border-[var(--color-editorial)]/60 focus:border-[var(--color-editorial)] focus:outline-none cursor-pointer"
        >
          {LANGUAGES.filter((l) => l.id !== 'auto').map((lang) => (
            <option key={`tgt-${lang.id}`} value={lang.id}>
              {lang.name}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
