// apps/web/src/pages/supplier/SupplierAccessPage.jsx
//
// GET /api/supplier/access/:token is completely inert (services/
// supplierAccess.js#getAccessPreview writes nothing) — corporate mail
// scanners click every link in an inbound email, and this page loading
// must never consume an attempt or mark the code as sent. Only the code
// submission below is a real action.

import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { supplier, ApiError } from '../../lib/api.js';
import '../auth/auth.css';
import './supplier.css';

export default function SupplierAccessPage() {
  const { token } = useParams();
  const navigate = useNavigate();

  const [preview, setPreview] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState(null);
  const [lockedMessage, setLockedMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [resent, setResent] = useState(false);

  useEffect(() => {
    supplier.preview(token)
      .then(setPreview)
      .catch((err) => setLoadError(
        err instanceof ApiError && err.isNotFound
          ? 'This link is no longer valid. Ask your contact to resend it.'
          : 'Could not load this link.',
      ));
  }, [token]);

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);
    setLockedMessage(null);
    setBusy(true);
    try {
      await supplier.submitCode(token, code);
      navigate('/s/negotiation', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 423) {
        setLockedMessage('Too many incorrect attempts. Try again in a few minutes.');
      } else if (err instanceof ApiError && err.code === 'CODE_EXPIRED') {
        setError('That code has expired. Request a new one below.');
      } else if (err instanceof ApiError && err.code === 'CODE_INCORRECT') {
        setError('That code is incorrect.');
      } else {
        setError(err.message ?? 'Could not verify that code.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleResend() {
    setError(null);
    try {
      await supplier.resendCode(token);
      setResent(true);
    } catch (err) {
      setError(err.message ?? 'Could not resend a code.');
    }
  }

  return (
    <div className="sup-code-shell">
      <div className="sup-code-box">
        {loadError && (
          <div className="notice notice-error"><div className="notice-body">{loadError}</div></div>
        )}

        {!loadError && !preview && <p className="auth-subtitle">Loading…</p>}

        {preview && (
          <>
            <h1 className="auth-title">{preview.orgName}</h1>
            <p className="auth-subtitle">
              Enter the 6-digit code sent to your email to view the discussion on {preview.itemName}.
            </p>

            {error && (
              <div className="notice notice-error" style={{ marginBottom: 'var(--spacing-md)' }}>
                <div className="notice-body">{error}</div>
              </div>
            )}
            {lockedMessage && (
              <div className="notice notice-warning" style={{ marginBottom: 'var(--spacing-md)' }}>
                <div className="notice-body">{lockedMessage}</div>
              </div>
            )}

            <form className="auth-form" onSubmit={handleSubmit}>
              <div className="field">
                <label className="field-label" htmlFor="supplier-code">Access code</label>
                <input
                  id="supplier-code"
                  autoComplete="one-time-code"
                  className="field-control sup-code-input"
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  autoFocus
                  required
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="000000"
                />
              </div>
              <button type="submit" className="btn btn-primary auth-submit" disabled={busy || code.length !== 6}>
                {busy ? 'Verifying…' : 'Continue'}
              </button>
            </form>

            <div className="auth-footer">
              {resent ? 'A new code is on its way.' : (
                <button type="button" className="auth-link" style={{ background: 'none', border: 'none', cursor: 'pointer' }} onClick={handleResend}>
                  Resend the code
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
