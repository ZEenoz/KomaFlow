import type { RemoteStageFallbackMessage } from '../shared/types';

/** How long one fallback warning stays visible before it fades out. */
const TOAST_DURATION_MS = 5_000;

/** Fade-out duration matching the inline transition below. */
const TOAST_FADE_MS = 180;

/** Stable id of the isolated host so repeated registrations reuse one toast stack. */
const TOAST_HOST_ID = 'kites-remote-fallback-toasts';

/** User-facing pipeline stage labels used in the warning sentence. */
const STAGE_LABELS: Record<string, string> = { ocr: 'OCR', bubble: 'Layout', inpaint: 'Inpaint', translate: 'Translation' };

/** Isolated toast host and its shadow root, created lazily on first warning. */
let toastHost: HTMLDivElement | null = null;
let toastRoot: ShadowRoot | null = null;
let isListenerRegistered = false;

/** Ensures the fixed toast host and stack exist; returns `null` before `<body>`. */
function ensureToastStack(): HTMLDivElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  if (!toastHost || !toastHost.isConnected || !toastRoot) {
    toastHost = document.getElementById(TOAST_HOST_ID) as HTMLDivElement | null;
    if (!toastHost) {
      toastHost = document.createElement('div');
      toastHost.id = TOAST_HOST_ID;
      toastHost.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;pointer-events:none;';
      document.body.appendChild(toastHost);
    }
    toastRoot = toastHost.shadowRoot ?? toastHost.attachShadow({ mode: 'open' });
    if (!toastRoot.querySelector('style')) {
      const style = document.createElement('style');
      style.textContent = `.stack{display:flex;flex-direction:column;gap:8px;align-items:flex-end}
        .toast{box-sizing:border-box;max-width:min(380px,calc(100vw - 32px));padding:9px 12px;border-radius:8px;background:#1f2937;color:#f9fafb;font:500 12px/1.4 system-ui,sans-serif;border:1px solid #4b5563;box-shadow:0 6px 20px rgba(0,0,0,.28);opacity:1;transform:translateY(0);transition:opacity ${TOAST_FADE_MS}ms ease,transform ${TOAST_FADE_MS}ms ease}
        .toast.is-leaving{opacity:0;transform:translateY(-4px)}`;
      toastRoot.appendChild(style);
    }
  }
  let stack = toastRoot.querySelector<HTMLDivElement>('.stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'stack';
    stack.setAttribute('aria-live', 'polite');
    toastRoot.appendChild(stack);
  }
  return stack;
}

/** Returns true only in the top frame so embedded readers never duplicate warnings. */
function isTopFrame(): boolean {
  try {
    return window.top === window;
  } catch {
    return false;
  }
}

/**
 * Renders one auto-dismissing, non-blocking remote fallback warning.
 *
 * @param payload - Stage, server, failure reason, and the local engine that took over.
 * @returns Nothing; a missing DOM (for example during teardown) is a no-op.
 */
export function renderRemoteFallbackToast(payload: RemoteStageFallbackMessage['payload']): void {
  const stack = ensureToastStack();
  if (!stack) return;
  const stage = STAGE_LABELS[payload.stage] ?? payload.stage;
  const reason = payload.reason.trim() || 'remote error';
  const fallback = payload.fallbackLabel.trim() || 'local engine';
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.setAttribute('role', 'status');
  toast.textContent = `Remote ${stage} failed (${reason}) → used ${fallback}`;
  stack.appendChild(toast);
  window.setTimeout(() => {
    toast.classList.add('is-leaving');
    window.setTimeout(() => toast.remove(), TOAST_FADE_MS);
  }, TOAST_DURATION_MS);
}

/**
 * Registers the content-script listener for background-forwarded fallback events.
 *
 * @returns Nothing; repeated calls are ignored so a re-injected script keeps one stack.
 */
export function registerRemoteFallbackToastListener(): void {
  if (isListenerRegistered || typeof chrome === 'undefined' || !chrome.runtime?.onMessage || !isTopFrame()) return;
  isListenerRegistered = true;
  chrome.runtime.onMessage.addListener((message: unknown) => {
    const candidate = message as { type?: unknown; payload?: RemoteStageFallbackMessage['payload'] } | undefined;
    const payload = candidate?.payload;
    if (candidate?.type !== 'REMOTE_STAGE_FALLBACK' || !payload) return false;
    if (typeof payload.stage !== 'string' || typeof payload.serverName !== 'string' ||
      typeof payload.reason !== 'string' || typeof payload.fallbackLabel !== 'string') return false;
    renderRemoteFallbackToast(payload);
    return false;
  });
}
