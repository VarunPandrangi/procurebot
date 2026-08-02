// packages/shared/negotiation-defaults.js
//
// Defaults for the wizard fields a buyer is allowed to skip.
//
// docs/DESIGN-PRINCIPLES.md's wizard spec makes step 3 skippable: "every
// field carries a sensible default, and the whole step is skippable. A
// user who skips gets a working negotiation." But `negotiations.deadline_at`
// and `negotiations.planned_rounds` are both NOT NULL in db/schema.js, and
// `planned_rounds > 0` is a CHECK constraint. So "skippable" is only true
// if something supplies a value — this file is that something.
//
// These live in packages/shared rather than in the route because the web
// wizard has to show the same numbers it is about to silently accept on
// the buyer's behalf. A default the user cannot see, in a field that
// decides when the bot starts conceding, is a surprise waiting to happen.
// They are not plan limits, so they are not in plans.js.

/**
 * How long a negotiation runs before the deadline. The policy engine's
 * concession curve is time-dependent (docs/NEGOTIATION-ENGINE.md,
 * "Boulware, not Conceder"), so this is not a cosmetic default — it is the
 * denominator of the concession schedule.
 */
export const DEFAULT_DEADLINE_DAYS = 14;

/**
 * Planned rounds, i.e. how many exchanges the concession curve is spread
 * across. Ten is the midpoint of the 20 historical negotiations measured
 * in docs/AUDIT.md (42 supplier messages across 13 negotiations that had
 * any bot turn), rounded up to leave room for a buyer who engages more
 * than the historical average.
 */
export const DEFAULT_PLANNED_ROUNDS = 10;

/** Policy profile when the buyer does not pick one. */
export const DEFAULT_POLICY_PROFILE = 'balanced';

/** Currency when the buyer does not pick one. ISO 4217, never a display string. */
export const DEFAULT_CURRENCY = 'INR';

export function defaultDeadlineAt(now = new Date()) {
  return new Date(now.getTime() + DEFAULT_DEADLINE_DAYS * 24 * 60 * 60 * 1000);
}
