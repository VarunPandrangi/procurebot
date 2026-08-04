// apps/web/src/components/StateBadge.jsx
//
// One state, rendered as SHAPE + LABEL. Never colour alone —
// docs/DESIGN-PRINCIPLES.md: "State must be unmistakable. Live, waiting,
// stalled, concluded, escalated — each visually distinct at a glance,
// never colour alone."
//
// The shape lives in CSS (.state-draft/.state-live/... in index.css) and
// the label is always printed next to it, so this is readable in
// greyscale, by a colourblind user, and by a screen reader.

import { deriveState } from '../lib/format.js';

export default function StateBadge({ negotiation, lastSupplierMessageAt = null, now = Date.now() }) {
  const state = deriveState(negotiation, { now, lastSupplierMessageAt });
  return (
    <span className={`state state-${state.key}`}>
      <span className="state-dot" aria-hidden="true" />
      {state.label}
    </span>
  );
}
