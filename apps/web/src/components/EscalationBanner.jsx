// apps/web/src/components/EscalationBanner.jsx
//
// docs/DESIGN-PRINCIPLES.md: "Escalated to buyer — the most important
// state in the product. It must be impossible to miss, and it must say
// exactly what the bot needs a decision on."
//
// Two things make that true here rather than aspirational:
//   1. It renders full-width, ABOVE the transcript, never inside a
//      scrollable region that could hide it.
//   2. escalationCopy (lib/format.js) is per-REASON, not a generic
//      "something went wrong" — extraction_failed, policy_undecided and
//      render_failed each get their own explanation of what stopped and
//      what the buyer is being asked to do about it.

import { escalationCopy } from '../lib/format.js';

export default function EscalationBanner({ negotiation, onResume, busy }) {
  if (!negotiation || negotiation.status !== 'escalated') return null;

  const copy = escalationCopy(negotiation.escalationReason, negotiation.escalationDetail ?? {});

  return (
    <div className="notice notice-escalate" style={{ marginBottom: 'var(--spacing-md)' }} role="alert">
      <span className="notice-glyph" aria-hidden="true" />
      <div className="notice-body">
        <div className="notice-title">{copy.title}</div>
        <div>{copy.body}</div>
        {copy.detail && (
          <div style={{ marginTop: 'var(--spacing-2xs)', color: 'var(--color-text-secondary)', fontSize: 'var(--font-size-13)' }}>
            {copy.detail}
          </div>
        )}
        <div style={{ marginTop: 'var(--spacing-sm)', display: 'flex', gap: 'var(--spacing-xs)' }}>
          <button type="button" className="btn btn-primary" onClick={onResume} disabled={busy}>
            {busy ? 'Resuming…' : 'Resume — let the bot try again'}
          </button>
        </div>
        <div style={{ marginTop: 'var(--spacing-2xs)', fontSize: 'var(--font-size-13)', color: 'var(--color-text-secondary)' }}>
          Or reply below yourself — sending a message clears this automatically.
        </div>
      </div>
    </div>
  );
}
