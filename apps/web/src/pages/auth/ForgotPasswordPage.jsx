// apps/web/src/pages/auth/ForgotPasswordPage.jsx
//
// There is no password-reset endpoint in the API — only
// POST /api/auth/magic/request, which emails a sign-in link. So this
// page is honestly labelled as what it does: it does not reset a
// password, it emails a way in that bypasses needing one.

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { auth } from '../../lib/api.js';
import './auth.css';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setBusy(true);
    try {
      // 202 always, even for an unknown address — the API deliberately
      // never confirms whether an email has an account.
      await auth.requestMagicLink(email);
    } finally {
      setBusy(false);
      setSent(true);
    }
  }

  return (
    <div className="auth-shell">
      <div className="auth-box">
        <div className="auth-mark">ProcureBot</div>
        <h1 className="auth-title">Email me a sign-in link</h1>
        <p className="auth-subtitle">No password needed — we'll send a link that signs you in directly.</p>

        {sent ? (
          <div className="notice notice-info">
            <div className="notice-body">
              If an account exists for that address, a sign-in link is on its way. It expires soon, so use it promptly.
            </div>
          </div>
        ) : (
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
            <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
              {busy ? 'Sending…' : 'Send link'}
            </button>
          </form>
        )}

        <div className="auth-footer">
          <Link to="/login">Back to sign in</Link>
        </div>
      </div>
    </div>
  );
}
