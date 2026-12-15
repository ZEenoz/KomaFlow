import type { PopupState } from '../../shared/types';
import LanguageSelector from './LanguageSelector';

interface AutoTranslateControlProps {
  state: PopupState;
  updateState: (updates: Partial<PopupState>) => void;
}

/**
 * Primary Home control card combining the Auto-Translate toggle and inline language pair selector.
 *
 * @param props - Live popup state and state updater.
 * @returns The unified auto-translate and language card.
 */
export default function AutoTranslateControl({ state, updateState }: AutoTranslateControlProps) {
  return (
    <section
      aria-label="Translation mode and language"
      className="flex flex-col gap-3 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-3"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <span className="block text-[13px] font-medium text-[var(--color-ink)]">
            Auto-translate
          </span>
          <span className="block text-xs text-[var(--color-muted)]">
            {state.isAuto
              ? 'Translates visible panels as you scroll'
              : 'Off — translate panels on click or crop'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => updateState({ isAuto: !state.isAuto })}
          className="kites-switch kites-switch-md shrink-0"
          data-state={state.isAuto ? 'checked' : 'unchecked'}
        >
          <span className="sr-only">Toggle auto-translate</span>
          <span className="kites-switch-thumb" />
        </button>
      </div>

      <div className="border-t border-[var(--color-dust)]/20 pt-2.5">
        <LanguageSelector state={state} updateState={updateState} compact />
      </div>
    </section>
  );
}
