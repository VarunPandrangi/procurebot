// apps/web/src/pages/auth/MagicLinkPage.jsx
//
// apps/api/lib/webUrls.js builds this link as /login/magic?token=...
// POST /api/auth/magic/consume signs in an existing address immediately.
// For an address with no account, the API answers COMPANY_NAME_REQUIRED
// rather than guessing — mirrored here by asking for the one missing
// field instead of failing outright.

import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { auth, ApiError } from '../../lib/api.js';
import { useAuth } from '../../lib/useAuth.jsx';
import './auth.css';

export default function MagicLinkPage() {
  const { signIn } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token');

  const [status, setStatus] = useState('working'); // working | needsCompany | error
  const [companyName, setCompanyName] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const attempted = useRef(false);

  async function consume(withCompanyName) {
    setBusy(true);
    setError(null);
    try {
      await signIn(() => auth.consumeMagicLink({
        token, ...(withCompanyName ? { companyName: withCompanyName } : {}),
      }));
      navigate('/', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'COMPANY_NAME_REQUIRED') {
        setStatus('needsCompany');
      } else {
        setStatus('error');
        setError(err instanceof ApiError ? err.message : 'This link could not be used.');
      }
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (attempted.current) return;
    attempted.current = true;
    if (!token) {
      setStatus('error');
      setError('This link is missing its token.');
      return;
    }
    consume();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  return (
    <div className="auth-shell">
      <div className="auth-box">
        <div className="auth-mark">ProcureBot</div>

        {status === 'working' && <p className="auth-subtitle">Signing you in…</p>}

        {status === 'needsCompany' && (
          <>
            <h1 className="auth-title">One more thing</h1>
            <p className="auth-subtitle">This is a new address — name your company to finish setting up.</p>
            <form
              className="auth-form"
              onSubmit={(e) => { e.preventDefault(); consume(companyName); }}
            >
              <div className="field">
                <label className="field-label" htmlFor="companyName">Company name</label>
                <input
                  id="companyName"
                  className="field-control"
                  required
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                />
              </div>
              <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
                {busy ? 'Creating account…' : 'Continue'}
              </button>
            </form>
          </>
        )}

        {status === 'error' && (
          <div className="notice notice-error">
            <div className="notice-body">
              {error}
              <div style={{ marginTop: 'var(--spacing-xs)' }}>
                <a className="auth-link" href="/forgot-password">Request a new link</a>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
