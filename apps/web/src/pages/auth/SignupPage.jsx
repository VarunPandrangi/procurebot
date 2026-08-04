// apps/web/src/pages/auth/SignupPage.jsx
//
// docs/DESIGN-PRINCIPLES.md: "Email + password, or 'email me a link'.
// Nothing else. No company size, no role, no 'how did you hear about
// us.'" Then step 2 is company name. Both land on one screen here
// (three fields total) because a single POST /api/auth/signup already
// creates the org and the user together — there is no server-side reason
// to split it into two screens, and doing so would only add a step
// between signup and "land in the product."

import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { auth, ApiError } from '../../lib/api.js';
import { useAuth } from '../../lib/useAuth.jsx';
import './auth.css';

export default function SignupPage() {
  const { signIn } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await signIn(() => auth.signup({ email, password, companyName }));
      // Straight into the product — no tour, no modal, per the principles.
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create your account.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-shell">
      <div className="auth-box">
        <div className="auth-mark">ProcureBot</div>
        <h1 className="auth-title">Create your account</h1>
        <p className="auth-subtitle">Three fields. Verify your email later, whenever you're ready to invite people or send a real negotiation.</p>

        {error && (
          <div className="notice notice-error" style={{ marginBottom: 'var(--spacing-md)' }}>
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
              autoComplete="email"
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
              autoComplete="new-password"
              minLength={8}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <span className="field-hint">At least 8 characters.</span>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="companyName">Company name</label>
            <input
              id="companyName"
              className="field-control"
              type="text"
              autoComplete="organization"
              required
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              placeholder="Acme Manufacturing"
            />
          </div>
          <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
            {busy ? 'Creating account…' : 'Create account'}
          </button>
        </form>

        <div className="auth-footer">
          Already have an account? <Link to="/login">Sign in</Link>
        </div>
      </div>
    </div>
  );
}
