import { useEffect, useRef, useState } from 'react';
import { signIn } from '../lib/api.ts';
import { ThemeToggle } from './ThemeToggle.tsx';

/**
 * The page holds no key the daemon accepts: ask for one. A self-hosted
 * server is opened from any device, where no `coplan open` link exists.
 */
export function SignIn() {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [wait, setWait] = useState(0);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  // Count the backoff down, so the message says when the next try is allowed.
  useEffect(() => {
    if (wait <= 0) return;
    const timer = window.setTimeout(() => setWait(wait - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [wait]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!key.trim() || busy || wait > 0) return;
    setBusy(true);
    try {
      const result = await signIn(key.trim());
      if (result.ok) {
        // A fresh start picks the key up everywhere: the list, the stream, the session.
        window.location.reload();
        return;
      }
      setError(result.error);
      setWait(result.retryAfter);
      setKey('');
      field.current?.focus();
    } catch {
      setError('Coplan did not answer. Check that the server is running.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="signin">
      <form className="signin-card" onSubmit={(e) => void submit(e)}>
        <div className="signin-brand">
          <span className="signin-logo" aria-hidden="true">co</span>
          <span>
            <b>Coplan</b>
            <small className="mono">{window.location.host}</small>
          </span>
          <span className="spacer" />
          <ThemeToggle />
        </div>
        <h1>Sign in to this server</h1>
        <p className="signin-hint">
          Paste a key from this server's <code>COPLAN_TOKEN</code>, or type the one-time code <code>coplan url --code</code> prints on the server.
        </p>
        <label className="field">
          Key or code
          <input
            ref={field}
            className="input mono"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={key}
            onChange={(e) => setKey(e.target.value)}
            aria-describedby={error ? 'signin-error' : undefined}
          />
        </label>
        {error && (
          <p id="signin-error" className="signin-error" role="alert">
            {error}
            {wait > 0 ? ` Try again in ${wait} second${wait === 1 ? '' : 's'}.` : ''}
          </p>
        )}
        <button type="submit" className="btn btn-primary signin-submit" disabled={busy || wait > 0 || !key.trim()}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <p className="signin-foot">The key is kept in this browser only. Sign out from the menu at the foot of the session list to forget it.</p>
      </form>
    </div>
  );
}
