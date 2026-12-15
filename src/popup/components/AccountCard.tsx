import React, { useState } from 'react';
import type { UserAccountInfo } from '../../shared/types';
import { LogOut, CheckCircle2, Cloud } from 'lucide-react';

const DAILY_CLOUD_QUOTA_LIMIT = 100;

interface AccountCardProps {
  userAccount?: UserAccountInfo;
  onAccountChange: (account?: UserAccountInfo) => void;
}

export const AccountCard: React.FC<AccountCardProps> = ({ userAccount, onAccountChange }) => {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const userAccountRef = React.useRef(userAccount);
  userAccountRef.current = userAccount;
  const onAccountChangeRef = React.useRef(onAccountChange);
  onAccountChangeRef.current = onAccountChange;

  React.useEffect(() => {
    if (userAccount?.signedIn && typeof chrome !== 'undefined' && chrome?.runtime?.sendMessage) {
      chrome.runtime.sendMessage({ type: 'REFRESH_CLOUD_QUOTA' }, (res) => {
        const latestAccount = userAccountRef.current;
        if (res?.success && res.quota && latestAccount) {
          onAccountChangeRef.current({
            ...latestAccount,
            quotaRemaining: res.quota.remaining,
            quotaResetsAt: res.quota.resetsAt,
          });
        }
      });
    }
  }, [userAccount?.signedIn]);

  const handleSignIn = () => {
    setIsLoading(true);
    setError(null);

    chrome.runtime.sendMessage({ type: 'SIGN_IN_GOOGLE' }, (response) => {
      setIsLoading(false);
      if (chrome.runtime.lastError || !response?.success) {
        setError(response?.error || chrome.runtime.lastError?.message || 'Sign in cancelled');
      } else if (response.userAccount) {
        onAccountChange(response.userAccount);
      }
    });
  };

  const handleSignOut = () => {
    setIsLoading(true);
    setError(null);

    chrome.runtime.sendMessage({ type: 'SIGN_OUT_GOOGLE' }, (response) => {
      setIsLoading(false);
      if (response?.success) {
        onAccountChange(undefined);
      } else {
        setError(response?.error || 'Sign out failed');
      }
    });
  };

  if (userAccount?.signedIn) {
    const initials = (userAccount.name || userAccount.email || 'U').slice(0, 1).toUpperCase();
    const remaining = userAccount.quotaRemaining !== undefined
      ? userAccount.quotaRemaining
      : DAILY_CLOUD_QUOTA_LIMIT;
    const quotaPercent = Math.max(0, Math.min(100, Math.round((remaining / DAILY_CLOUD_QUOTA_LIMIT) * 100)));

    return (
      <div className="flex flex-col gap-3 rounded-xl border border-[var(--color-dust)]/35 bg-[var(--color-vellum)] p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--color-muted)]">
            <Cloud size={15} strokeWidth={1.5} className="text-[var(--color-editorial)]" />
            <span>KomaFlow Cloud Pass</span>
          </div>
          <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 size={12} strokeWidth={1.5} />
            Active
          </span>
        </div>

        <div className="flex items-center gap-2.5">
          {userAccount.picture ? (
            <img
              src={userAccount.picture}
              alt="User"
              className="h-8 w-8 shrink-0 rounded-full border border-[var(--color-dust)]/40 object-cover"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--color-editorial)]/30 bg-[var(--color-accent-fill)]/15 text-xs font-semibold text-[var(--color-editorial)]">
              {initials}
            </div>
          )}

          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-[var(--color-ink)]">
              {userAccount.name || 'Google User'}
            </div>
            <div className="truncate text-[11px] text-[var(--color-muted)]">
              {userAccount.email}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-1.5 border-t border-[var(--color-dust)]/20 pt-2.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-mono tabular-nums text-[var(--color-muted)]">
              {remaining} / {DAILY_CLOUD_QUOTA_LIMIT} translations left
            </span>
            <span className="font-mono font-medium tabular-nums text-[var(--color-editorial)]">
              {quotaPercent}%
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-paper)]">
            <div
              className="h-full rounded-full bg-[var(--color-editorial)] transition-[width] duration-300"
              style={{ width: `${quotaPercent}%` }}
            />
          </div>
        </div>

        <button
          type="button"
          onClick={handleSignOut}
          disabled={isLoading}
          className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--color-dust)]/35 bg-[var(--color-paper)] text-xs font-medium text-[var(--color-muted)] transition-colors hover:border-[var(--color-editorial)]/60 hover:text-[var(--color-ink)] cursor-pointer disabled:opacity-50"
        >
          <LogOut size={14} strokeWidth={1.5} />
          <span>{isLoading ? 'Signing out…' : 'Sign out'}</span>
        </button>

        {error && (
          <div className="rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-500">
            {error}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-[var(--color-dust)]/35 bg-[var(--color-vellum)] p-3">
      <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--color-ink)]">
        <Cloud size={15} strokeWidth={1.5} className="text-[var(--color-editorial)]" />
        <span>Shared Translation Pool</span>
      </div>

      <p className="text-xs leading-relaxed text-[var(--color-muted)]">
        Sign in to use <span className="font-medium text-[var(--color-ink)]">100 free cloud translations/day</span> across Gemma, Mistral, and NVIDIA models.
      </p>

      <button
        type="button"
        onClick={handleSignIn}
        disabled={isLoading}
        className="flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-[var(--color-dust)]/45 bg-[var(--color-paper)] px-3 text-xs font-medium text-[var(--color-ink)] transition-colors hover:border-[var(--color-editorial)]/70 cursor-pointer disabled:opacity-60"
      >
        <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill="#4285F4"
            d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
          />
          <path
            fill="#34A853"
            d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
          />
          <path
            fill="#FBBC05"
            d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
          />
          <path
            fill="#EA4335"
            d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
          />
        </svg>
        <span>{isLoading ? 'Connecting Google…' : 'Sign in with Google'}</span>
      </button>

      {error && (
        <div className="rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-500">
          {error}
        </div>
      )}
    </div>
  );
};
