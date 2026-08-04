// apps/web/src/pages/auth/AcceptInvitePage.jsx
//
// GET is inert (services/invites.js#getInvitePreview writes nothing) so
// loading this page never consumes the invite — the buyer might be
// forwarding it, or a mail scanner might have clicked it first.
//
// The API doesn't say upfront whether this address already has an
// account, so a password field is offered but not required; if the
// address turns out to be new, POST answers PASSWORD_REQUIRED and this
// page asks for one instead of failing outright.

import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { invites, ApiError } from '../../lib/api.js';
import { useAuth } from '../../lib/useAuth.jsx';
import './auth.css';

export default function AcceptInvitePage() {
  const { token } = useParams();
  const { signIn } = useAuth();
  const navigate = useNavigate();

  const [preview, setPreview] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [password, setPassword] = useState('');
  const [needsPassword, setNeedsPassword] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invites.preview(token)
      .then(setPreview)
      .catch((err) => setLoadError(
        err instanceof ApiError && err.isNotFound
          ? 'This invite is invalid, expired, or has already been used.'
          : 'Could not load this invite.',
      ));
  }, [token]);

  async function handleAccept(e) {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(() => invites.accept(token, password ? { password } : {}));
      navigate('/', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'PASSWORD_REQUIRED') {
        setNeedsPassword(true);
      } else {
        setError(err instanceof ApiError ? err.message : 'Could not accept this invite.');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-shell">
      <div className="auth-box">
        <div className="auth-mark">ProcureBot</div>

        {loadError && (
          <div className="notice notice-error"><div className="notice-body">{loadError}</div></div>
        )}

        {!loadError && !preview && <p className="auth-subtitle">Loading invite…</p>}

        {preview && (
          <>
            <h1 className="auth-title">Join {preview.orgName}</h1>
            <p className="auth-subtitle">
              You've been invited to join as {preview.role === 'admin' ? 'an admin' : 'a member'}, for {preview.email}.
            </p>

            {error && (
              <div className="notice notice-error" style={{ marginBottom: 'var(--spacing-md)' }}>
                <div className="notice-body">{error}</div>
              </div>
            )}

            <form className="auth-form" onSubmit={handleAccept}>
              {needsPassword && (
                <div className="field">
                  <label className="field-label" htmlFor="password">Set a password</label>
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
                </div>
              )}
              <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
                {busy ? 'Joining…' : `Join ${preview.orgName}`}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
