// apps/api/services/negotiationState.js
//
// The read model behind GET /api/negotiations/:id/state — everything the
// buyer's negotiation view needs that isn't the transcript, in one round
// trip.
//
// Buyer-only, and that is the whole reason it can exist. It returns
// targets, walk-away floors, remaining concession budget and the bot's
// reasoning: exactly the material docs/NEGOTIATION-ENGINE.md says "exists
// only in the database" and must never reach the counterparty. There is
// no supplier equivalent of this file and there must never be one —
// routes/supplier/ has no issues route at all, and
// getNegotiationForSupplier trims the negotiation row for the same
// reason.
//
// It is a thin composition, not new logic: buildState already computes
// positions and the reciprocity counters, and the policy engine already
// wrote its rationale down. This joins the ledger to issue keys (the
// ledger stores issueId, which is meaningless in a UI) and picks up the
// most recent decision.

import { and, eq, desc, inArray } from 'drizzle-orm';
import { concessionLedger, negotiationIssues, policyDecisions } from '../db/schema.js';
import { buildState } from './negotiation-state/index.js';
import { getNegotiationWithSupplier } from './negotiations.js';

/**
 * Ledger rows with the issue key attached and the raw ids dropped.
 *
 * `magnitudeBpOfBudget` is the number that makes a concession legible —
 * "we gave 12% of the price budget" is comparable across issues with
 * different scales and currencies in a way that a raw magnitude never is.
 * It is also the exact quantity the diminishing-increment rule is
 * enforced in, so showing it means the buyer sees what the engine sees.
 */
async function loadLedger(tx, orgId, negotiationId) {
  const rows = await tx.select().from(concessionLedger)
    .where(and(
      eq(concessionLedger.orgId, orgId),
      eq(concessionLedger.negotiationId, negotiationId),
    ))
    .orderBy(concessionLedger.roundNumber, concessionLedger.createdAt);

  if (rows.length === 0) return [];

  // Resolve issueId -> issueKey across every version, not just current
  // ones: a ledger entry written before the buyer revised an issue points
  // at the retired version, and dropping those would silently shorten the
  // history.
  const issueIds = [...new Set(rows.map((r) => r.issueId))];
  const issueRows = await tx.select({
    id: negotiationIssues.id,
    issueKey: negotiationIssues.issueKey,
    valueScale: negotiationIssues.valueScale,
    currency: negotiationIssues.currency,
  }).from(negotiationIssues)
    .where(and(
      eq(negotiationIssues.orgId, orgId),
      inArray(negotiationIssues.id, issueIds),
    ));
  const byId = new Map(issueRows.map((i) => [i.id, i]));

  return rows.map((r) => {
    const issue = byId.get(r.issueId);
    return {
      roundNumber: r.roundNumber,
      issueKey: issue?.issueKey ?? null,
      valueScale: issue?.valueScale ?? 0,
      currency: issue?.currency ?? null,
      direction: r.direction,
      fromValue: r.fromValue,
      toValue: r.toValue,
      magnitude: r.magnitude,
      magnitudeBpOfBudget: r.magnitudeBpOfBudget,
      pairedAsk: r.pairedAsk,
      createdAt: r.createdAt,
    };
  });
}

/**
 * The most recent policy decision, for "why did the bot do that".
 * rationale and rationaleCode are written by policy code, never by a
 * model (db/schema.js is explicit about this), so surfacing them to the
 * buyer is showing them the actual decision rule rather than a
 * post-hoc explanation.
 */
async function loadLatestDecision(tx, orgId, negotiationId) {
  const [row] = await tx.select({
    id: policyDecisions.id,
    roundNumber: policyDecisions.roundNumber,
    move: policyDecisions.move,
    rationale: policyDecisions.rationale,
    rationaleCode: policyDecisions.rationaleCode,
    ourPackageUtilityBp: policyDecisions.ourPackageUtilityBp,
    supplierPackageUtilityBp: policyDecisions.supplierPackageUtilityBp,
    acceptanceThresholdBp: policyDecisions.acceptanceThresholdBp,
    floorCheckPassed: policyDecisions.floorCheckPassed,
    chosenDelaySeconds: policyDecisions.chosenDelaySeconds,
    createdAt: policyDecisions.createdAt,
  }).from(policyDecisions)
    .where(and(
      eq(policyDecisions.orgId, orgId),
      eq(policyDecisions.negotiationId, negotiationId),
    ))
    .orderBy(desc(policyDecisions.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * @returns negotiation (with supplier identity and escalation fields),
 *          issues with per-issue positions, the ledger, and the latest
 *          decision. Throws 404 for another org's negotiation — the join
 *          in getNegotiationWithSupplier is org-scoped in the query.
 */
export async function getNegotiationState(tx, orgId, negotiationId) {
  // Ownership resolves first and throws before anything else is read.
  const negotiation = await getNegotiationWithSupplier(tx, orgId, negotiationId);

  const [state, ledger, latestDecision] = await Promise.all([
    buildState(tx, { orgId, negotiationId }),
    loadLedger(tx, orgId, negotiationId),
    loadLatestDecision(tx, orgId, negotiationId),
  ]);

  // Fold the position onto each issue rather than making the client join
  // two arrays by key to render one row.
  const issues = state.issues.map((issue) => {
    const position = state.positions[issue.issueKey] ?? {};
    return {
      ...issue,
      ourValue: position.ourValue ?? null,
      theirValue: position.theirValue ?? null,
      remainingBudget: position.remainingBudget ?? (issue.concessionBudget - issue.concessionUsed),
    };
  });

  return {
    negotiation,
    issues,
    ledger,
    latestDecision,
    counterparty: state.counterparty,
    ledgerSummary: state.ledger,
    time: state.time,
  };
}
