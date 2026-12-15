import { useState } from 'react';
import {
  validateRemoteServerBaseUrl,
  type RemoteLocalFallbackOverrides,
  type RemoteServerConfig,
} from '../../shared/remoteServer';
import {
  DEFAULT_FALLBACK_VALUES,
  FALLBACK_SELECTORS,
  hasCustomFallbacks,
  validateRemoteServerViaBackground,
  type FallbackValues,
} from '../services/remoteServerFormSupport';

interface AddRemoteServerFormProps {
  /** Existing registration to edit; omitted when adding a new server. */
  initialServer?: RemoteServerConfig;
  onSave: (server: RemoteServerConfig) => void;
  onCancel: () => void;
}

/** Tailwind classes shared by every text input in the form. */
const FIELD_CLASS =
  'w-full p-2 text-sm bg-[var(--color-paper)] border border-[var(--color-dust)] rounded focus:outline-none focus:border-[var(--color-ink)] transition-colors placeholder:text-[var(--color-muted)]';

/**
 * Renders the add/edit form for one self-hosted Remote GPU server.
 *
 * The saved API key is never written into the DOM: on edit the field starts blank and a blank
 * submission keeps the stored key.
 *
 * @param props - Optional server to edit plus save/cancel callbacks.
 * @returns The server registration form.
 */
export default function AddRemoteServerForm({ initialServer, onSave, onCancel }: AddRemoteServerFormProps) {
  const [name, setName] = useState(initialServer?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(initialServer?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [fallbackToLocal, setFallbackToLocal] = useState(initialServer?.fallbackToLocal ?? false);
  const [showFallbacks, setShowFallbacks] = useState(Boolean(initialServer?.localFallbacks));
  const [fallbacks, setFallbacks] = useState<FallbackValues>(() => ({
    ocr: initialServer?.localFallbacks?.ocr ?? DEFAULT_FALLBACK_VALUES.ocr,
    bubble: initialServer?.localFallbacks?.bubble ?? DEFAULT_FALLBACK_VALUES.bubble,
    inpaint: initialServer?.localFallbacks?.inpaint ?? DEFAULT_FALLBACK_VALUES.inpaint,
    translate: initialServer?.localFallbacks?.translate ?? DEFAULT_FALLBACK_VALUES.translate,
  }));
  const [validationError, setValidationError] = useState('');
  const [isValidating, setIsValidating] = useState(false);

  /**
   * Validates the connection, then saves the registration with its capability snapshot.
   *
   * @returns Nothing; failures render inline and keep the form open.
   */
  const handleSave = async (): Promise<void> => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setValidationError('Name is required.');
      return;
    }
    const target = validateRemoteServerBaseUrl(baseUrl);
    if (!target.normalized) {
      setValidationError(target.error ?? 'Base URL is invalid.');
      return;
    }

    const effectiveApiKey = apiKey.trim() || initialServer?.apiKey || '';
    setIsValidating(true);
    setValidationError('');
    try {
      const response = await validateRemoteServerViaBackground(target.normalized, effectiveApiKey);
      if (!response.ok || !response.capabilities) {
        setValidationError(response.error ?? 'Could not validate this Remote GPU server.');
        return;
      }
      const localFallbacks: RemoteLocalFallbackOverrides = {
        ocr: fallbacks.ocr,
        bubble: fallbacks.bubble === 'off' ? 'off' : 'heuristic',
        inpaint: fallbacks.inpaint,
        translate: fallbacks.translate,
      };
      onSave({
        id: initialServer?.id ?? `rsrv_${crypto.randomUUID()}`,
        name: trimmedName,
        baseUrl: target.normalized,
        apiKey: effectiveApiKey,
        fallbackToLocal,
        ...(fallbackToLocal && hasCustomFallbacks(fallbacks) ? { localFallbacks } : {}),
        capabilities: response.capabilities,
        capabilitiesFetchedAt: Date.now(),
      });
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : 'Error validating Remote GPU server.');
    } finally {
      setIsValidating(false);
    }
  };

  return (
    <div className="p-3 bg-[var(--color-vellum)] border border-[var(--color-dust)] rounded-md flex flex-col gap-2.5 text-left">
      <h3 className="text-sm font-bold text-[var(--color-editorial)]">
        {initialServer ? 'Edit Remote Server' : 'Add Remote Server'}
      </h3>

      <label className="block">
        <span className="text-xs font-semibold text-[var(--color-muted)] uppercase mb-1 block">Name</span>
        <input autoFocus type="text" placeholder="e.g. Kaggle 2x T4" value={name}
          onChange={(event) => setName(event.target.value)} disabled={isValidating} className={FIELD_CLASS} />
      </label>

      <label className="block">
        <span className="text-xs font-semibold text-[var(--color-muted)] uppercase mb-1 block">Base URL</span>
        <input type="url" placeholder="https://your-gpu-tunnel.example.com" value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)} disabled={isValidating} className={FIELD_CLASS} />
        <span className="mt-1 block text-[11px] text-[var(--color-muted)]">Gateway root, without /api/v1.</span>
      </label>

      <label className="block">
        <span className="text-xs font-semibold text-[var(--color-muted)] uppercase mb-1 block">API Key</span>
        <input type="password" autoComplete="new-password"
          placeholder={initialServer ? 'Leave blank to keep the current key' : 'Bearer token (optional)'}
          value={apiKey} onChange={(event) => setApiKey(event.target.value)} disabled={isValidating}
          className={FIELD_CLASS} />
      </label>

      <label className="flex items-center gap-2 text-xs text-[var(--color-ink)] cursor-pointer">
        <input type="checkbox" checked={fallbackToLocal} disabled={isValidating}
          onChange={(event) => setFallbackToLocal(event.target.checked)}
          className="accent-[var(--color-editorial)]" />
        <span>Fallback to Local if a remote stage fails</span>
      </label>

      <button type="button" onClick={() => setShowFallbacks(!showFallbacks)}
        className="self-start text-xs text-[var(--color-editorial)] font-medium hover:underline cursor-pointer">
        {showFallbacks ? '▾' : '▸'} Customize local fallbacks
      </button>

      {showFallbacks && (
        <div className="grid grid-cols-2 gap-1.5">
          {FALLBACK_SELECTORS.map((selector) => (
            <label key={selector.key} className="flex flex-col gap-0.5">
              <span className="text-[10px] font-semibold uppercase text-[var(--color-muted)]">{selector.label}</span>
              <select value={fallbacks[selector.key]} disabled={isValidating}
                onChange={(event) => setFallbacks((prev) => ({ ...prev, [selector.key]: event.target.value }))}
                className="p-1.5 text-xs bg-[var(--color-paper)] border border-[var(--color-dust)] rounded focus:outline-none focus:border-[var(--color-ink)] cursor-pointer">
                {selector.options.map((option) => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
      )}

      {validationError && <p role="alert" className="text-xs text-red-600 leading-tight">{validationError}</p>}

      <div className="flex gap-2">
        <button type="button" onClick={() => void handleSave()} disabled={isValidating}
          className="flex-1 py-2 bg-[var(--color-ink)] text-[var(--color-paper)] text-sm font-bold rounded hover:bg-[var(--color-accent-fill)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">
          {isValidating ? 'Testing Server...' : initialServer ? 'Save Changes' : 'Save Server'}
        </button>
        <button type="button" onClick={onCancel} disabled={isValidating}
          className="flex-1 py-2 bg-transparent border border-[var(--color-dust)] text-[var(--color-ink)] text-sm font-bold rounded hover:bg-[var(--color-dust)] transition-colors cursor-pointer disabled:opacity-50">
          Cancel
        </button>
      </div>
    </div>
  );
}
