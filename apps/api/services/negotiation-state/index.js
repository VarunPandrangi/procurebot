// apps/api/services/negotiation-state/index.js
//
// Stage [2] of docs/NEGOTIATION-ENGINE.md. Pure reads. No LLM call, no
// writes, no decisions — this module answers "where does the negotiation
// actually stand" and hands that to the policy engine, which decides.
//
// Every function takes a `tx` and is called from inside req.withOrg(...),
// following services/org.js's convention: nothing here opens a
// transaction of its own (see middleware/buyerSession.js on why nesting
// withOrgContext is a pool-exhaustion bug).
//
// The output of buildState() is persisted verbatim into
// policy_decisions.stateSnapshot. db/schema.js's comment on that column
// requires it to be "complete enough to re-run the policy
// deterministically" — that is what makes replaying the historical
// negotiations a real capability rather than an aspiration, and it is why
// this module returns plain JSON-safe values (numbers, strings, ISO
// dates) rather than Date objects or Drizzle rows. A snapshot that
// JSON.stringify mangles is a snapshot that cannot be replayed.

import { and, eq, asc, desc } from 'drizzle-orm';
import {
  negotiations,
  negotiationIssues,
  messages,
  extractions,
  concessionLedger,
} from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';

/**
 * Bumped when the SHAPE of the snapshot changes in a way that would make
 * an older stored snapshot re-run differently. Stored alongside every
 * policy decision so a replay can refuse to compare across incompatible
 * shapes instead of silently producing a meaningless delta.
 */
export const STATE_VERSION = 'state-v1';

/** JSON-safe: an ISO string or null, never a Date. */
function iso(value) {
  return value instanceof Date ? value.toISOString() : (value ?? null);
}

/**
 * Is `value` on the acceptable side of `floor`, given the issue's
 * direction? A plain numeric comparison, exported because it is the
 * single most important predicate in the system — docs/NEGOTIATION-ENGINE.md
 * calls the walk-away check "a comparison in code, outside the model's
 * reach", and this is that comparison. It takes three numbers and a
 * direction string. There is no argument through which supplier text
 * could reach it.
 */
export function isWithinFloor(value, floorValue, direction) {
  if (value === null || value === undefined) return true;
  return direction === 'lower_is_better' ? value <= floorValue : value >= floorValue;
}

/** Which of two values is better for us, given direction. */
export function isBetterThan(a, b, direction) {
  return direction === 'lower_is_better' ? a < b : a > b;
}

/**
 * Current (isCurrent) issue rows only. The table is versioned and
 * immutable-once-superseded (db/schema.js + the prevent_issue_mutation
 * trigger), so "the issues" always means the current version — a policy
 * decision that read a retired row would be deciding against weights the
 * buyer has already changed.
 */
export async function listCurrentIssues(tx, orgId, negotiationId) {
  return tx.select().from(negotiationIssues)
    .where(and(
      eq(negotiationIssues.orgId, orgId),
      eq(negotiationIssues.negotiationId, negotiationId),
      eq(negotiationIssues.isCurrent, true),
    ))
    .orderBy(asc(negotiationIssues.issueKey));
}

export async function listLedger(tx, orgId, negotiationId) {
  return tx.select().from(concessionLedger)
    .where(and(
      eq(concessionLedger.orgId, orgId),
      eq(concessionLedger.negotiationId, negotiationId),
    ))
    .orderBy(asc(concessionLedger.roundNumber), asc(concessionLedger.createdAt));
}

/**
 * Successful extractions, newest first. Failed ones are deliberately
 * excluded: a failed extraction carries no interpretation of the
 * supplier's message, and letting one into the state would let an
 * extraction outage read as "the supplier said nothing", which is a
 * different and much more dangerous claim.
 */
export async function listExtractions(tx, orgId, negotiationId) {
  return tx.select().from(extractions)
    .where(and(
      eq(extractions.orgId, orgId),
      eq(extractions.negotiationId, negotiationId),
      eq(extractions.status, 'succeeded'),
    ))
    .orderBy(desc(extractions.createdAt));
}

/**
 * The concession ledger, summarised per issue and in total.
 *
 * `consecutiveGivenWithoutReceipt` is the reciprocity counter that
 * docs/NEGOTIATION-ENGINE.md's rule 2 turns on ("never concede twice
 * consecutively without movement from the other side"). It counts
 * `given` entries at the tail of the ledger with no intervening
 * `received` entry — walking backwards from the end, not summing the
 * whole history, because reciprocity is about the current exchange, not
 * the lifetime balance.
 */
export function summariseLedger(ledgerRows) {
  const given = ledgerRows.filter((r) => r.direction === 'given');
  const received = ledgerRows.filter((r) => r.direction === 'received');

  let consecutiveGivenWithoutReceipt = 0;
  for (let i = ledgerRows.length - 1; i >= 0; i -= 1) {
    if (ledgerRows[i].direction === 'received') break;
    consecutiveGivenWithoutReceipt += 1;
  }

  const lastGiven = given.length ? given[given.length - 1] : null;
  const lastReceived = received.length ? received[received.length - 1] : null;

  const perIssue = {};
  for (const row of ledgerRows) {
    const bucket = perIssue[row.issueId] || (perIssue[row.issueId] = {
      givenCount: 0, receivedCount: 0, givenMagnitude: 0, receivedMagnitude: 0,
      lastGivenBpOfBudget: null,
    });
    if (row.direction === 'given') {
      bucket.givenCount += 1;
      bucket.givenMagnitude += row.magnitude;
      bucket.lastGivenBpOfBudget = row.magnitudeBpOfBudget;
    } else {
      bucket.receivedCount += 1;
      bucket.receivedMagnitude += row.magnitude;
    }
  }

  return {
    givenCount: given.length,
    receivedCount: received.length,
    consecutiveGivenWithoutReceipt,
    // The diminishing-increment rule compares against this, in bp of
    // budget rather than raw magnitude, so issues with different budgets
    // and scales stay comparable (db/schema.js's magnitudeBpOfBudget).
    lastGivenBpOfBudget: lastGiven ? lastGiven.magnitudeBpOfBudget : null,
    lastGivenRound: lastGiven ? lastGiven.roundNumber : null,
    lastReceivedRound: lastReceived ? lastReceived.roundNumber : null,
    perIssue,
  };
}

/**
 * Our current position and theirs, per issue.
 *
 * Ours is derived from the ledger (we start at the anchor and every
 * `given` entry moves us), never from the rendered text — a position read
 * back out of prose is the legacy system's mistake (docs/AUDIT.md §2.5).
 * Theirs comes from the most recent extraction that carried a value for
 * that issue.
 */
export function derivePositions(issues, ledgerRows, latestExtraction) {
  const positions = {};
  for (const issue of issues) {
    const givenForIssue = ledgerRows.filter(
      (r) => r.issueId === issue.id && r.direction === 'given',
    );
    const ourValue = givenForIssue.length
      ? givenForIssue[givenForIssue.length - 1].toValue
      : null;

    const receivedForIssue = ledgerRows.filter(
      (r) => r.issueId === issue.id && r.direction === 'received',
    );
    let theirValue = receivedForIssue.length
      ? receivedForIssue[receivedForIssue.length - 1].toValue
      : null;

    // The price issue additionally accepts the promoted column on
    // extractions, which exists precisely so the common case does not
    // require unpacking jsonb (db/schema.js's comment on
    // offeredPriceValue).
    if (theirValue === null && latestExtraction && issue.issueKey === 'unit_price') {
      if (latestExtraction.offeredPriceValue !== null
        && latestExtraction.offeredPriceValue !== undefined) {
        theirValue = latestExtraction.offeredPriceValue;
      }
    }

    positions[issue.issueKey] = {
      issueId: issue.id,
      ourValue,
      theirValue,
      remainingBudget: issue.concessionBudget - issue.concessionUsed,
    };
  }
  return positions;
}

/**
 * The full snapshot. JSON-safe throughout — see the file header on why
 * that is a correctness requirement and not a style preference.
 */
export async function buildState(tx, { orgId, negotiationId, now = new Date() }) {
  const [negotiation] = await tx.select().from(negotiations)
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)));
  if (!negotiation) throw notFound('Negotiation');

  const [issues, ledgerRows, extractionRows] = await Promise.all([
    listCurrentIssues(tx, orgId, negotiationId),
    listLedger(tx, orgId, negotiationId),
    listExtractions(tx, orgId, negotiationId),
  ]);

  const messageRows = await tx.select({
    id: messages.id,
    seq: messages.seq,
    role: messages.role,
    createdAt: messages.createdAt,
    contentLength: messages.content,
  }).from(messages)
    .where(and(eq(messages.orgId, orgId), eq(messages.negotiationId, negotiationId)))
    .orderBy(asc(messages.seq));

  const latestExtraction = extractionRows[0] || null;
  const ledger = summariseLedger(ledgerRows);
  const positions = derivePositions(issues, ledgerRows, latestExtraction);

  const deadlineAt = negotiation.deadlineAt;
  const openedAt = negotiation.openedAt || negotiation.createdAt;
  const totalMs = deadlineAt.getTime() - openedAt.getTime();
  const elapsedMs = now.getTime() - openedAt.getTime();

  // The last supplier message's length, which the rendering stage caps
  // its own output against (docs/AUDIT.md §2.3: the bot wrote 9.4x longer
  // than the human it was talking to). Length only — the text itself is
  // deliberately absent from the snapshot, because the policy engine must
  // not be able to read it.
  const lastSupplierMessage = [...messageRows].reverse().find((m) => m.role === 'supplier');

  return {
    stateVersion: STATE_VERSION,
    negotiation: {
      id: negotiation.id,
      status: negotiation.status,
      currency: negotiation.currency,
      policyProfile: negotiation.policyProfile,
      roundNumber: negotiation.roundNumber,
      plannedRounds: negotiation.plannedRounds,
      deadlineAt: iso(deadlineAt),
      openedAt: iso(openedAt),
      utilityAtAllFloorsBp: negotiation.utilityAtAllFloorsBp ?? null,
    },
    time: {
      now: iso(now),
      elapsedMs,
      remainingMs: deadlineAt.getTime() - now.getTime(),
      // Fraction of the negotiation's clock that has run, clamped to
      // [0,1]. This is the `t/T` of the concession curve; a negotiation
      // past its deadline holds at 1 rather than extrapolating the curve
      // into a region where it would concede more than the whole budget.
      elapsedFraction: totalMs > 0 ? Math.min(1, Math.max(0, elapsedMs / totalMs)) : 1,
    },
    issues: issues.map((i) => ({
      id: i.id,
      issueKey: i.issueKey,
      valueKind: i.valueKind,
      direction: i.direction,
      unitCode: i.unitCode,
      currency: i.currency,
      valueScale: i.valueScale,
      quotedValue: i.quotedValue,
      targetValue: i.targetValue,
      walkAwayValue: i.walkAwayValue,
      weightBp: i.weightBp,
      concessionBudget: i.concessionBudget,
      concessionUsed: i.concessionUsed,
      version: i.version,
    })),
    positions,
    ledger,
    ledgerEntries: ledgerRows.map((r) => ({
      issueId: r.issueId,
      roundNumber: r.roundNumber,
      direction: r.direction,
      fromValue: r.fromValue,
      toValue: r.toValue,
      magnitude: r.magnitude,
      magnitudeBpOfBudget: r.magnitudeBpOfBudget,
    })),
    counterparty: {
      stance: latestExtraction?.stance ?? null,
      askedQuestion: latestExtraction?.askedQuestion ?? null,
      // Claims are cited back at the supplier later ("you said capacity
      // was the constraint"), which is the veteran move
      // docs/NEGOTIATION-ENGINE.md §2 describes. Kept as extracted
      // structure, never as raw supplier prose.
      claims: extractionRows.flatMap((e) => (e.payload?.claims ?? [])),
      lastMessageLength: lastSupplierMessage ? lastSupplierMessage.contentLength.length : null,
      supplierMessageCount: messageRows.filter((m) => m.role === 'supplier').length,
    },
    counts: {
      messages: messageRows.length,
      botMessages: messageRows.filter((m) => m.role === 'bot').length,
      extractions: extractionRows.length,
    },
  };
}
