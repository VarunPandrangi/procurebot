// apps/web/src/lib/format.js
//
// Display formatting and state derivation. Pure functions, no React, so
// the rules that decide what a buyer sees are unit-testable without
// mounting anything.

/**
 * Scaled integers -> a string a person reads.
 *
 * apps/api stores money as an integer plus an explicit `valueScale`
 * (schema.js: "valueScale = 4 means the stored integer 1087500
 * represents 108.7500"). Indian per-unit procurement pricing routinely
 * needs more than two decimals, which is why it is not plain minor
 * units.
 *
 * The scaling is done with integer arithmetic on the string rather than
 * `value / 10 ** scale`, because float division reintroduces exactly the
 * representation error the integer storage exists to avoid — 10875 at
 * scale 2 must be "108.75" and never "108.74999999999999".
 */
export function formatScaled(value, valueScale = 0, { grouping = true } = {}) {
  if (value === null || value === undefined) return null;

  const negative = value < 0;
  const digits = String(Math.abs(Math.trunc(value))).padStart(valueScale + 1, '0');
  const whole = valueScale === 0 ? digits : digits.slice(0, -valueScale);
  const fraction = valueScale === 0 ? '' : digits.slice(-valueScale);

  const groupedWhole = grouping
    ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    : whole;

  return `${negative ? '-' : ''}${groupedWhole}${fraction ? `.${fraction}` : ''}`;
}

/** With the currency code trailing, the way a procurement doc writes it. */
export function formatMoney(value, valueScale, currency) {
  const n = formatScaled(value, valueScale);
  if (n === null) return null;
  return currency ? `${n} ${currency}` : n;
}

/** Basis points -> percent, e.g. 1250 -> "12.50%". */
export function formatBp(bp) {
  if (bp === null || bp === undefined) return null;
  return `${(bp / 100).toFixed(2)}%`;
}

/** Signed percent, so direction is legible without relying on colour. */
export function formatSignedBp(bp) {
  if (bp === null || bp === undefined) return null;
  const sign = bp > 0 ? '+' : '';
  return `${sign}${(bp / 100).toFixed(2)}%`;
}

/**
 * How far `value` sits from `target`, in basis points, respecting the
 * issue's direction so "worse" is always positive.
 */
export function gapBpFromTarget(value, targetValue, direction) {
  if (value === null || value === undefined || !targetValue) return null;
  const raw = ((value - targetValue) / Math.abs(targetValue)) * 10000;
  return Math.round(direction === 'higher_is_better' ? -raw : raw);
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Compact elapsed time: "just now", "4m", "3h", "2d". */
export function timeAgo(iso, now = Date.now()) {
  if (!iso) return null;
  const diff = now - new Date(iso).getTime();
  if (diff < MINUTE) return 'just now';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h ago`;
  return `${Math.floor(diff / DAY)}d ago`;
}

/** Countdown to a future instant: "1:23" or "0:07". Null once elapsed. */
export function countdownTo(iso, now = Date.now()) {
  if (!iso) return null;
  const remaining = new Date(iso).getTime() - now;
  if (remaining <= 0) return null;
  const total = Math.ceil(remaining / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Deadline framing: "in 6d", "in 4h", "overdue". */
export function deadlineLabel(iso, now = Date.now()) {
  if (!iso) return null;
  const diff = new Date(iso).getTime() - now;
  if (diff <= 0) return 'overdue';
  if (diff < HOUR) return `in ${Math.max(1, Math.floor(diff / MINUTE))}m`;
  if (diff < DAY) return `in ${Math.floor(diff / HOUR)}h`;
  return `in ${Math.floor(diff / DAY)}d`;
}

/**
 * A negotiation goes this long with no supplier message before we call
 * it stalled. docs/DESIGN-PRINCIPLES.md: "Supplier hasn't replied — say
 * so plainly, with elapsed time and a nudge action. Silence in the UI
 * reads as breakage."
 */
export const STALLED_AFTER_MS = 48 * HOUR;

/**
 * The single place that decides which of the seven display states a
 * negotiation is in.
 *
 * Order matters and encodes priority. Escalated outranks everything
 * short of closed: if the bot has stopped and is waiting on a human,
 * that is the fact worth showing, not that a reply is also pending or
 * that the supplier has gone quiet.
 *
 * `key` maps to a `.state-*` class in index.css, where each state is a
 * distinct SHAPE, so the result survives greyscale.
 */
export function deriveState(negotiation, { now = Date.now(), lastSupplierMessageAt = null } = {}) {
  if (!negotiation) return { key: 'draft', label: 'Draft' };

  const { status, outcomeReason, escalatedAt, pendingReplyAt } = negotiation;

  if (status === 'closed') {
    if (outcomeReason === 'walked_away') {
      return { key: 'walked', label: 'Walked away', terminal: true };
    }
    if (outcomeReason === 'concluded') {
      return { key: 'concluded', label: 'Concluded', terminal: true };
    }
    if (outcomeReason === 'expired') {
      return { key: 'walked', label: 'Expired', terminal: true };
    }
    return { key: 'concluded', label: 'Closed', terminal: true };
  }

  if (status === 'escalated' || escalatedAt) {
    return { key: 'escalated', label: 'Needs you', urgent: true };
  }

  if (status === 'draft') return { key: 'draft', label: 'Draft' };

  if (status === 'awaiting_supplier') {
    return { key: 'awaiting', label: 'Awaiting supplier' };
  }

  // Active. A scheduled bot reply is the more specific thing to say.
  if (pendingReplyAt && new Date(pendingReplyAt).getTime() > now) {
    return { key: 'live', label: 'Replying', pending: true };
  }

  if (lastSupplierMessageAt && now - new Date(lastSupplierMessageAt).getTime() > STALLED_AFTER_MS) {
    return { key: 'stalled', label: 'Stalled' };
  }

  return { key: 'live', label: 'Live' };
}

/**
 * What the bot needs from the buyer, in words, per escalation reason.
 *
 * Every variant leads with the fact that nothing was sent to the
 * supplier. That is the buyer's first question and the most reassuring
 * thing they can be told — docs/AUDIT.md N9 measured 21% of production
 * bot turns being an error string delivered to the counterparty, and
 * the whole architecture exists so that cannot happen. Saying so is how
 * the UI earns the trust the engine is owed.
 */
export function escalationCopy(reason, detail = {}) {
  switch (reason) {
    case 'extraction_failed':
      return {
        title: 'The bot could not read the supplier\'s last message',
        body: 'Nothing was sent to the supplier. Reply yourself, or resume to let the bot try again on their next message.',
        detail: detail.errorCode ? `Reader error: ${detail.errorCode}` : null,
      };
    case 'policy_undecided':
      return {
        title: 'The bot could not choose a move',
        body: 'It reached a position its rules do not cover, so it stopped rather than guess. Nothing was sent to the supplier.',
        detail: detail.rationale || detail.rationaleCode || null,
      };
    case 'render_failed':
      return {
        title: detail.move
          ? `The bot decided to ${String(detail.move).replace(/_/g, ' ')}, but could not word it safely`
          : 'The bot could not word its reply safely',
        body: `Every attempt broke a rule — quoting an unapproved number, or disclosing your target. Nothing was sent to the supplier${
          detail.attempts ? ` after ${detail.attempts} attempts` : ''}.`,
        detail: detail.rationale || null,
      };
    default:
      // Same guarantee, same words. A future escalation reason must not
      // reassure the buyer differently from the three that exist today —
      // the phrase is the promise, and it should read identically
      // whatever stopped the bot.
      return {
        title: 'This negotiation needs you',
        body: 'The bot stopped. Nothing was sent to the supplier.',
        detail: null,
      };
  }
}

/** Policy move -> a phrase a buyer reads without a glossary. */
export function moveLabel(move) {
  const labels = {
    anchor: 'opened',
    hold: 'held position',
    concede: 'conceded',
    trade: 'traded',
    bundle: 'offered alternatives',
    probe: 'asked a question',
    deadline_pressure: 'pressed on time',
    escalate: 'sought approval',
    accept: 'accepted',
    walk_away: 'walked away',
    needs_human_review: 'stopped for review',
  };
  return labels[move] ?? String(move ?? '').replace(/_/g, ' ');
}
