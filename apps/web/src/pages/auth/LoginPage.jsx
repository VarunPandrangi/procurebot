// apps/web/src/pages/auth/LoginPage.jsx

import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { auth, ApiError } from '../../lib/api.js';
import { useAuth } from '../../lib/useAuth.jsx';
import AssemblyStage from '../../components/AssemblyStage.jsx';
import './auth.css';

export default function LoginPage() {
  const { signIn } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const from = location.state?.from?.pathname ?? '/';

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await signIn(() => auth.login({ email, password }));
      navigate(from, { replace: true });
    } catch (err) {
      // INVALID_CREDENTIALS is identical whether the email exists or
      // not, by design (apps/api's no-enumeration rule) — the copy here
      // matches that rather than trying to guess which one it was.
      setError(err instanceof ApiError ? err.message : 'Could not sign in.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-shell auth-login">
      <section className="auth-login-context" aria-labelledby="negotiation-heading">
        <div className="auth-context-brand">ProcureBot</div>
        <div className="auth-context-copy">
          <h2 id="negotiation-heading">Supplier<br />negotiations</h2>
          <p>Set your buying terms, invite suppliers, and review every offer in one place.</p>
        </div>
        <AssemblyStage />
      </section>
      <div className="auth-box">

        <h1 className="auth-title">Sign in</h1>
        <p className="auth-subtitle">Open your buyer workspace.</p>

        {error && (
          <div role="alert" className="notice notice-error" style={{ marginBottom: 'var(--spacing-md)' }}>
            <div className="notice-body">{error}</div>
          </div>
        )}

        <form className="auth-form" onSubmit={handleSubmit}>
          <div className="field">
            <label className="field-label" htmlFor="email">Email</label>
            <input
              id="email"
              className="field-control"
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="password">Password</label>
            <input
              id="password"
              className="field-control"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>

        <div className="auth-divider">or</div>
        <Link to="/forgot-password" className="btn btn-secondary auth-submit auth-center" style={{ textDecoration: 'none' }}>
          Email me a sign-in link
        </Link>

        <div className="auth-footer">
          New here? <Link to="/signup">Create an account</Link>
        </div>
      </div>
    </main>
  );
}
