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
  const manualOnly = negotiation.escalationDetail?.errorCode === 'LLM_NO_KEY';

  return (
    <section className="neg-review" aria-labelledby="review-title">
      <div>
        <div role="alert">
          <h2 id="review-title">{manualOnly ? 'Automated replies are off' : copy.title}</h2>
          <p>{manualOnly ? 'You can reply directly below.' : copy.body}</p>
        </div>
        {!manualOnly && copy.detail && (
          <details><summary>Decision details</summary><p>{copy.detail}</p></details>
        )}
      </div>
      {manualOnly
        ? <a className="neg-action-link" href="#neg-message">Write a reply</a>
        : <button type="button" className="neg-action-link" onClick={onResume} disabled={busy}>
            {busy ? 'Resuming…' : 'Resume assistant'}
          </button>}
    </section>
  );
}
