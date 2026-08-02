// apps/api/services/rendering/delay.js
//
// Response latency. docs/AUDIT.md §2.3 measured the bot replying in 10.6s
// average (max 22.3s) against the supplier's 111s average — and replying
// to every message, exactly once, forever. The asymmetry is the tell: no
// human composes 650 characters of commercial argument in ten seconds.
//
// The delay is also a tactic, not only camouflage. A hold or a firm
// counter should sit longer than an acknowledgement; silence is pressure.
//
// db/schema.js puts a CHECK on messages: a bot message's visible_at may
// not exceed created_at + 180 seconds. This module must respect that BY
// CONSTRUCTION rather than by luck — every return path is clamped, and
// the test asserts the bound over many random draws, because a delay bug
// that only sometimes exceeds the cap would surface as an intermittent
// constraint violation in production.

/** Hard ceiling from the schema CHECK. Never emit more than this. */
export const MAX_DELAY_SECONDS = 180;

/**
 * Per-move delay bands, in seconds. Chosen relative to the supplier's
 * measured 111s average so the bot's typical reply is not reliably
 * faster than the human's — the specific tell the audit identified.
 */
const MOVE_BANDS = {
  accept: [20, 70],
  probe: [30, 90],
  anchor: [45, 120],
  concede: [60, 150],
  trade: [60, 150],
  bundle: [70, 165],
  escalate: [90, 180],
  deadline_pressure: [80, 170],
  hold: [90, 180],
  walk_away: [90, 180],
};

const DEFAULT_BAND = [45, 150];

/**
 * @param move   the policy move
 * @param random injectable RNG so tests are deterministic; defaults to Math.random
 * @returns integer seconds in [0, MAX_DELAY_SECONDS]
 */
export function chooseDelaySeconds(move, { random = Math.random } = {}) {
  const [min, max] = MOVE_BANDS[move] ?? DEFAULT_BAND;
  const span = Math.max(0, max - min);
  const raw = min + random() * span;
  // Clamped on both ends regardless of what the band table says, so a bad
  // edit to MOVE_BANDS cannot produce a value the database will reject.
  return Math.max(0, Math.min(MAX_DELAY_SECONDS, Math.round(raw)));
}

/** The visible_at timestamp for a bot message decided now. */
export function visibleAtFor(move, { now = new Date(), random = Math.random } = {}) {
  const seconds = chooseDelaySeconds(move, { random });
  return { visibleAt: new Date(now.getTime() + seconds * 1000), delaySeconds: seconds };
}
