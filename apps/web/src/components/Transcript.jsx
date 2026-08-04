// apps/web/src/components/Transcript.jsx
//
// Shared by the buyer and supplier negotiation views — the message SHAPE
// returned by the API is identical for both audiences
// (db/queries/messages.js#listMessagesForAudience selects the whole
// row for either); what differs is which rows arrive and how a role
// maps to "us" vs "them" for the viewer looking at it.
//
// The supplier must never see the word "bot", "AI", or any admission
// that the buyer's side is automated — apps/api's own rendering prompt
// writes bot messages to read as a person on the buying team, and this
// component preserves that: a bot-authored message is labelled with the
// counterparty's name for a supplier viewer, exactly like a human
// buyer message would be.

import './Transcript.css';

function sideFor(role, viewerRole) {
  if (viewerRole === 'buyer') return role === 'buyer' || role === 'bot' ? 'own' : role === 'system' ? 'system' : 'other';
  return role === 'supplier' ? 'own' : role === 'system' ? 'system' : 'other';
}

function labelFor(role, viewerRole, counterpartyName) {
  if (role === 'system') return 'System';
  if (viewerRole === 'buyer') {
    if (role === 'buyer') return 'You';
    if (role === 'bot') return 'Negotiator';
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
        return (
          <div key={m.id} className={`transcript-row transcript-${side}${isPendingBot ? ' is-pending' : ''}`}>
            <div className="transcript-meta">
              <span className="transcript-label">{labelFor(m.role, viewerRole, counterpartyName)}</span>
              <span className="transcript-time">
                {isPendingBot && pendingCountdown ? `sending in ${pendingCountdown}` : formatClock(m.visibleAt)}
              </span>
            </div>
            <div className="transcript-content">{m.content}</div>
          </div>
        );
      })}
    </div>
  );
}
