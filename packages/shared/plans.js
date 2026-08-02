// packages/shared/plans.js
//
// THE single place a quota, seat count, or feature flag is allowed to live
// (CLAUDE.md, "Plans and limits"). If you are about to write a number like
// `3` or `if (members.length >= 5)` into a route handler, it belongs here
// instead. A limit written in two places is a limit that will disagree
// with itself the first time a plan changes, and the disagreement will be
// discovered by a customer.
//
// `planKey` is the value stored in `organizations.plan_key` and
// `subscriptions.plan_key`. Both columns are plain text rather than an
// enum precisely so a new plan is a change to this file and not an
// `ALTER TYPE` migration.
//
// `Infinity` is used deliberately for "no limit" rather than null or -1:
// every call site is a `>=` comparison, and `x >= Infinity` is false for
// every finite x without the call site needing to special-case anything.
// It does not survive JSON.stringify (it becomes null), so anything that
// serializes a plan to the client must map it explicitly — see
// `serializePlan` at the bottom.

export const PLANS = {
  free: {
    key: 'free',
    name: 'Free',
    seats: 2,
    negotiationsPerMonth: 3,
    // Suppliers are contacted by email on the buyer's behalf, so an
    // unverified free account sending real negotiations is a spam vector
    // as well as a support problem. Verification gating is a plan-level
    // flag rather than a hardcoded check so an enterprise plan with SSO
    // can eventually turn it off.
    requiresEmailVerificationToSend: true,
    requiresEmailVerificationToInvite: true,
    byokLlmKey: false,
    auditLogRetentionDays: 30,
  },
  starter: {
    key: 'starter',
    name: 'Starter',
    seats: 5,
    negotiationsPerMonth: 25,
    requiresEmailVerificationToSend: true,
    requiresEmailVerificationToInvite: true,
    byokLlmKey: false,
    auditLogRetentionDays: 365,
  },
  growth: {
    key: 'growth',
    name: 'Growth',
    seats: 20,
    negotiationsPerMonth: 200,
    requiresEmailVerificationToSend: true,
    requiresEmailVerificationToInvite: true,
    byokLlmKey: true,
    auditLogRetentionDays: 365,
  },
  enterprise: {
    key: 'enterprise',
    name: 'Enterprise',
    seats: Infinity,
    negotiationsPerMonth: Infinity,
    requiresEmailVerificationToSend: true,
    requiresEmailVerificationToInvite: true,
    byokLlmKey: true,
    auditLogRetentionDays: 2555,
  },
};

export const DEFAULT_PLAN_KEY = 'free';

/**
 * Resolve a plan by key, falling back to the free plan for an unknown
 * value. Deliberately falls back to the *most* restrictive plan: an
 * organization whose plan_key somehow does not match this file should be
 * limited, not unlimited.
 */
export function getPlan(planKey) {
  return PLANS[planKey] ?? PLANS[DEFAULT_PLAN_KEY];
}

/**
 * True when adding one more member would exceed the plan's seat count.
 * `currentSeats` must count accepted memberships plus outstanding
 * invites — an org that can invite unlimited people and only trips the
 * limit at acceptance has no seat limit in practice.
 */
export function wouldExceedSeats(planKey, currentSeats) {
  return currentSeats + 1 > getPlan(planKey).seats;
}

/** JSON-safe form. Infinity is not representable in JSON; null means "unlimited". */
export function serializePlan(planKey) {
  const plan = getPlan(planKey);
  return {
    ...plan,
    seats: Number.isFinite(plan.seats) ? plan.seats : null,
    negotiationsPerMonth: Number.isFinite(plan.negotiationsPerMonth)
      ? plan.negotiationsPerMonth
      : null,
  };
}
