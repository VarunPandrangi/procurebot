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

import { useCallback, useEffect, useState } from 'react';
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

  const load = useCallback(async () => {
    const [neg, msgList] = await Promise.all([
      supplier.negotiation(),
      supplier.messages({ limit: 200 }),
    ]);
    setNegotiation(neg);
    setMsgs(msgList.messages);
  }, []);

  useEffect(() => {
    load().catch((err) => setError(
      err instanceof ApiError && err.isAuth
        ? 'Your session has expired. Use your access link again.'
        : err.message,
    ));
  }, [load]);

  useSocketEvent('message', (message) => {
    setMsgs((prev) => {
      if (!prev) return prev;
      if (prev.some((m) => m.id === message.id)) return prev;
      return [...prev, message];
    });
  });

  async function handleSend(e) {
    e.preventDefault();
    const content = composer.trim();
    if (!content) return;
    setSending(true);
    try {
      const message = await supplier.sendMessage(content);
      setMsgs((prev) => (prev.some((m) => m.id === message.id) ? prev : [...(prev ?? []), message]));
      setComposer('');
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  }

  if (error) {
    return (
      <div className="sup-shell">
        <div className="sup-body">
          <div className="notice notice-error"><div className="notice-body">{error}</div></div>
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
