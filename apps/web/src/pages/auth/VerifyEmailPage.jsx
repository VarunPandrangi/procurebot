// apps/web/src/pages/auth/VerifyEmailPage.jsx
//
// apps/api/lib/webUrls.js builds this as /verify-email?token=... .
// Confirming is unauthenticated (the token IS the credential), so this
// works whether or not the visitor's session cookie is still around.

import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { auth, ApiError } from '../../lib/api.js';
import './auth.css';

export default function VerifyEmailPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token');
  const [status, setStatus] = useState('working'); // working | done | error
  const [error, setError] = useState(null);
  const attempted = useRef(false);

  useEffect(() => {
    if (attempted.current) return;
    attempted.current = true;
    if (!token) {
      setStatus('error');
      setError('This link is missing its token.');
      return;
    }
    auth.confirmVerification(token)
      .then(() => setStatus('done'))
      .catch((err) => {
        setStatus('error');
        setError(err instanceof ApiError ? err.message : 'This link could not be used.');
      });
  }, [token]);

  return (
    <div className="auth-shell">
      <div className="auth-box">
        <div className="auth-mark">ProcureBot</div>

        {status === 'working' && <p className="auth-subtitle">Verifying your email…</p>}

        {status === 'done' && (
          <>
            <h1 className="auth-title">Email verified</h1>
            <div className="notice notice-info" style={{ marginBottom: 'var(--spacing-md)' }}>
              <div className="notice-body">You can now invite teammates and send real negotiations.</div>
            </div>
            <Link to="/" className="btn btn-primary auth-submit" style={{ textDecoration: 'none' }}>
              Go to negotiations
            </Link>
          </>
        )}

        {status === 'error' && (
          <div className="notice notice-error">
            <div className="notice-body">{error}</div>
          </div>
        )}
      </div>
    </div>
  );
}
