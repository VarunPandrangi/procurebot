// apps/web/src/components/Transcript.jsx
//
// Shared by the buyer and supplier negotiation views — the message SHAPE
// returned by the API is identical for both audiences
// (db/queries/messages.js#listMessagesForAudience selects the whole
// row for either); what differs is which rows arrive and how a role
// maps to "us" vs "them" for the viewer looking at it.
//
// Automated turns use the same layout as buyer messages with a distinct
// author label, so both participants can tell them apart in the record.

import './Transcript.css';

function sideFor(role, viewerRole) {
  if (viewerRole === 'buyer') return role === 'buyer' || role === 'bot' ? 'own' : role === 'system' ? 'system' : 'other';
  return role === 'supplier' ? 'own' : role === 'system' ? 'system' : 'other';
}

function labelFor(role, viewerRole, counterpartyName) {
  if (role === 'system') return 'System';
  if (role === 'bot') return 'Negotiation assistant';
  if (viewerRole === 'buyer') {
    if (role === 'buyer') return 'You';
    return counterpartyName ?? 'Supplier';
  }
  if (role === 'supplier') return 'You';
  return counterpartyName ?? 'Buyer';
}

function formatClock(iso) {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

export default function Transcript({ messages, viewerRole, counterpartyName, pendingCountdown = null }) {
  if (messages.length === 0) {
    return (
      <div className="empty">
        <div className="empty-line">No messages yet.</div>
      </div>
    );
  }

  return (
    <div className="transcript">
      {messages.map((m) => {
        const side = sideFor(m.role, viewerRole);
        const isPendingBot = m.role === 'bot' && m.isPending;
        const author = labelFor(m.role, viewerRole, counterpartyName);
        const initials = author.split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
        return (
          <div key={m.id} className={`transcript-row transcript-${side}${isPendingBot ? ' is-pending' : ''}`}>
            <span className="transcript-initials" aria-hidden="true">{initials}</span>
            <div className="transcript-entry">
              <div className="transcript-meta">
                <span className="transcript-label">{author}</span>
                {isPendingBot && pendingCountdown
                  ? <span className="transcript-time">Sending in {pendingCountdown}</span>
                  : <time className="transcript-time" dateTime={m.visibleAt}>{formatClock(m.visibleAt)}</time>}
              </div>
              <div className="transcript-content">{m.content}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
