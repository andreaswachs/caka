/**
 * Shown when /api/me returns 401.
 *
 * In dev mode the BFF accepts a static API key — this screen collects it and
 * stores it for the client, which attaches it to every call. In oidc mode
 * the screen offers the redirect to the provider; the cookie set by the
 * callback is all the client needs.
 */

import { useState } from "react";

export function LoginGate({
  onDevKey,
  hasDevKey,
  onClearKey,
}: {
  onDevKey: (key: string) => Promise<boolean>;
  hasDevKey: boolean;
  onClearKey: () => void;
}) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"choose" | "dev">(hasDevKey ? "dev" : "choose");

  const tryDev = async (k: string) => {
    setBusy(true);
    setError(null);
    const ok = await onDevKey(k);
    setBusy(false);
    if (!ok) setError("That key was not accepted.");
  };

  return (
    <div className="h-screen grid place-items-center bg-background">
      <div className="w-full max-w-sm px-6">
        <div className="flex flex-col items-center gap-3 mb-8">
          <svg width="40" height="40" viewBox="0 0 32 32" aria-hidden>
            <rect width="32" height="32" rx="7" fill="#171c22" />
            <path d="M8 22c6-1 10-5 11-11-4 1-7 4-8 7z" fill="#d98e4a" />
            <path d="M12 24c5-2 8-6 9-13" stroke="#7fa8c9" strokeWidth="1.6" fill="none" strokeLinecap="round" />
          </svg>
          <h1 className="text-[17px] font-semibold tracking-tight">Cloud Agents</h1>
          <p className="text-[12.5px] text-muted-foreground text-center leading-relaxed">
            Sign in to reach your kagent conversations.
          </p>
        </div>

        {mode === "choose" ? (
          <div className="space-y-2">
            <a
              href="/auth/login"
              className="flex items-center justify-center h-10 rounded-md bg-primary text-primary-foreground text-[13px] font-medium hover:bg-primary/90 transition-colors"
            >
              Continue with SSO
            </a>
            <button
              onClick={() => setMode("dev")}
              className="w-full h-10 rounded-md border border-border text-[13px] text-muted-foreground hover:text-foreground hover:bg-surface transition-colors"
            >
              Use a development key
            </button>
          </div>
        ) : (
          <form
            className="space-y-3"
            onSubmit={e => {
              e.preventDefault();
              if (key.trim()) tryDev(key.trim());
            }}
          >
            <label className="block">
              <span className="block text-[11px] text-muted-foreground mb-1.5">API key</span>
              <input
                autoFocus
                type="password"
                value={key}
                onChange={e => setKey(e.target.value)}
                className="w-full h-10 rounded-md bg-surface border border-border px-3 text-[13px] font-mono outline-none focus:border-primary/40"
                placeholder="cak-…"
              />
            </label>
            {error && <p className="text-[12px] text-destructive">{error}</p>}
            <button
              type="submit"
              disabled={busy || !key.trim()}
              className="w-full h-10 rounded-md bg-primary text-primary-foreground text-[13px] font-medium hover:bg-primary/90 disabled:opacity-40 transition-colors"
            >
              {busy ? "Checking…" : "Unlock"}
            </button>
            {hasDevKey && (
              <button
                type="button"
                onClick={onClearKey}
                className="w-full text-[11px] text-muted-foreground hover:text-destructive font-mono transition-colors"
              >
                clear stored key
              </button>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
