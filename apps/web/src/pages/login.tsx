import { useState } from 'react';
import { api, type User } from '../api/client';

export function Login({ onLogin }: { onLogin: (user: User) => void }) {
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword]     = useState('');
  const [error, setError]           = useState('');
  const [busy, setBusy]             = useState(false);

  const backdrop = `linear-gradient(90deg,rgba(10,26,29,.72) 0%,rgba(10,26,29,.42) 50%,rgba(10,26,29,.18) 100%),url(${import.meta.env.BASE_URL}lens-look-storefront.png)`;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!identifier) { setError('Choose Admin or Employee.'); return; }
    setBusy(true); setError('');
    try {
      onLogin((await api.login(identifier, password)).user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not sign in');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="login" style={{ backgroundImage: backdrop }}>
      <section>
        <div className="brand">Lens&amp;Look</div>
        <p className="eyebrow hero-eyebrow">NOW IN BADAMI &amp; ILKAL</p>
        <h1>Your shop.<br />Your numbers.</h1>
      </section>

      <form onSubmit={submit}>
        <label>
          Username
          <input
            id="login-as"
            name="login-as"
            autoComplete="username"
            value={identifier}
            onChange={e => setIdentifier(e.target.value.trim().toLowerCase())}
            placeholder="e.g. ullas, employee2, employee, admin"
            required
          />
        </label>

        <label>
          Password
          <input
            id="password"
            name="password"
            autoComplete="current-password"
            type="password"
            value={password}
            onChange={e => setPassword(e.target.value)}
            required
          />
        </label>

        {error && <p className="error">{error}</p>}

        <button className="primary" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </main>
  );
}
