// apps/web/src/pages/supplier/SupplierNegotiationPage.jsx
//
// "The transcript and nothing else. No product explanation, no nav, no
// branding of yours over the buying company's." The header names the
// buying company (buyerCompanyName from the deliberately narrow
// supplierNegotiation.js#getNegotiationForSupplier payload — no target,
// no walk-away, no round number, no pendingReplyAt), never ProcureBot.
//
// Owns its own SocketProvider: this route renders outside the buyer
// shell entirely (see App.jsx), so nothing upstream has opened a
// connection. A supplier socket auto-joins its own room server-side on
// connect (sockets/index.js) — this page never calls
// useNegotiationRoom, which is the buyer-only join flow; a supplier
// socket has no handler for it and an ack would hang forever.

import { useCallback, useEffect, useRef, useState } from 'react';
import { readTranscript, mergeMessage } from '../../lib/transcript.js';
import { supplier, ApiError } from '../../lib/api.js';
import { SocketProvider, useSocketEvent } from '../../lib/socket.jsx';
import ConnectionIndicator from '../../components/ConnectionIndicator.jsx';
import Transcript from '../../components/Transcript.jsx';
import './supplier.css';

function SupplierNegotiationInner() {
  const [negotiation, setNegotiation] = useState(null);
  const [msgs, setMsgs] = useState(null);
  const [error, setError] = useState(null);
  const [composer, setComposer] = useState('');
  const [sending, setSending] = useState(false);

  const revision = useRef(0);
  const [sendError, setSendError] = useState(null);

  const refresh = useCallback(() => {
    const request = ++revision.current;
    Promise.all([supplier.negotiation(), readTranscript(supplier.messages)])
      .then(([neg, messages]) => {
        if (request !== revision.current) return;
        setError(null);
        setNegotiation(neg);
        setMsgs(messages);
      })
      .catch((err) => {
        if (request !== revision.current) return;
        setError(err instanceof ApiError && err.isAuth
          ? 'Your session has expired. Use your access link again.' : err.message);
      });
  }, []);

  useEffect(refresh, [refresh]);
  useSocketEvent('connect', refresh);
  useSocketEvent('message', (message) => {
    setMsgs((prev) => mergeMessage(prev, message));
    refresh();
  });

  async function handleSend(e) {
    e.preventDefault();
    const content = composer.trim();
    if (!content || sending) return;
    setSendError(null);
    setSending(true);
    try {
      const message = await supplier.sendMessage(content);
      setMsgs((prev) => mergeMessage(prev, message));
      setComposer((draft) => draft === composer ? '' : draft);
    } catch (err) {
      setSendError(err.message);
    } finally {
      setSending(false);
    }
  }

  if (error && !negotiation) {
    return (
      <div className="sup-shell">
        <div className="sup-body">
          <div className="notice notice-error"><div className="notice-body">{error} <button type="button" onClick={refresh}>Retry</button></div></div>
        </div>
      </div>
    );
  }

  if (!negotiation || !msgs) {
    return (
      <div className="sup-shell">
        <div className="sup-body">
          <div className="skeleton" style={{ height: '24px', width: '220px', marginBottom: 'var(--spacing-md)' }} />
          <div className="skeleton" style={{ height: '160px' }} />
        </div>
      </div>
    );
  }

  const closed = negotiation.status === 'closed';

  return (
    <div className="sup-shell">
      <div className="sup-header">
        <h1 className="sup-header-title">{negotiation.buyerCompanyName}</h1>
        <div className="sup-header-sub">{negotiation.itemName}{closed ? ' · Closed' : ''}</div>
      </div>
      <div className="sup-body">
        <ConnectionIndicator />
        {error && <p role="alert">{error} <button type="button" onClick={refresh}>Retry</button></p>}
        {sendError && <p role="alert">{sendError}</p>}
        <Transcript messages={msgs} viewerRole="supplier" counterpartyName={negotiation.buyerCompanyName} />
        {!closed && (
          <form className="composer" onSubmit={handleSend}>
            <textarea
              className="field-control"
              aria-label="Message"
              placeholder="Type a message…"
              value={composer}
              onChange={(e) => setComposer(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) handleSend(e);
              }}
            />
            <button type="submit" className="btn btn-primary" disabled={sending || !composer.trim()}>
              {sending ? 'Sending…' : 'Send'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export default function SupplierNegotiationPage() {
  return (
    <SocketProvider enabled>
      <SupplierNegotiationInner />
    </SocketProvider>
  );
}
