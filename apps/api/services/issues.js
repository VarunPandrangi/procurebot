// apps/api/services/issues.js
//
// negotiation_issues is versioned and immutable once superseded
// (drizzle/0001's prevent_issue_mutation trigger, and the partial unique
// index negotiation_issues_one_current_per_issue_idx: exactly one
// isCurrent row per (negotiationId, issueKey)). Every write here follows
// the same two-statement order inside one transaction:
//
//   1. UPDATE the current row -> isCurrent = false, supersededAt = now()
//      (allowed: the trigger only blocks an UPDATE where OLD.is_current
//      is ALREADY false)
//   2. INSERT the new row -> version = old.version + 1, isCurrent = true
//
// Reversed, the INSERT hits the unique index before the retiring UPDATE
// has run.

import { eq, and } from 'drizzle-orm';
import { negotiationIssues } from '../db/schema.js';
import { AppError, notFound } from '../lib/errors.js';
import { getNegotiationForOrg } from './negotiations.js';

function validateFavorableSide({ direction, targetValue, walkAwayValue }) {
  const ok = direction === 'lower_is_better' ? targetValue <= walkAwayValue : targetValue >= walkAwayValue;
  if (!ok) {
    throw new AppError(
      'INVALID_TARGET_WALKAWAY',
      `For ${direction}, target must be on the favorable side of the walk-away value.`,
      422,
    );
  }
}

export async function listIssues(tx, orgId, negotiationId) {
  await getNegotiationForOrg(tx, orgId, negotiationId);
  return tx.select().from(negotiationIssues)
    .where(and(eq(negotiationIssues.negotiationId, negotiationId), eq(negotiationIssues.orgId, orgId), eq(negotiationIssues.isCurrent, true)));
}

export async function getIssue(tx, orgId, negotiationId, issueId) {
  await getNegotiationForOrg(tx, orgId, negotiationId);
  const [row] = await tx.select().from(negotiationIssues)
    .where(and(eq(negotiationIssues.id, issueId), eq(negotiationIssues.orgId, orgId), eq(negotiationIssues.negotiationId, negotiationId)));
  if (!row) throw notFound('Issue');
  return row;
}

export async function createIssue(tx, orgId, negotiationId, body) {
  await getNegotiationForOrg(tx, orgId, negotiationId);

  const [existing] = await tx.select({ id: negotiationIssues.id }).from(negotiationIssues)
    .where(and(
      eq(negotiationIssues.negotiationId, negotiationId),
      eq(negotiationIssues.orgId, orgId),
      eq(negotiationIssues.issueKey, body.issueKey),
      eq(negotiationIssues.isCurrent, true),
    ));
  if (existing) {
    throw new AppError('ISSUE_EXISTS', `An issue with key "${body.issueKey}" already exists — use PATCH/PUT to update it.`, 409);
  }

  validateFavorableSide(body);

  const [row] = await tx.insert(negotiationIssues).values({
    orgId,
    negotiationId,
    issueKey: body.issueKey,
    valueKind: body.valueKind,
    direction: body.direction,
    unitCode: body.unitCode ?? null,
    currency: body.currency ?? null,
    valueScale: body.valueScale ?? 0,
    quotedValue: body.quotedValue ?? null,
    targetValue: body.targetValue,
    walkAwayValue: body.walkAwayValue,
    weightBp: body.weightBp,
    concessionBudget: body.concessionBudget,
    notes: body.notes ?? null,
  }).returning();
  return row;
}

async function loadCurrentForUpdate(tx, orgId, negotiationId, issueId) {
  const [row] = await tx.select().from(negotiationIssues)
    .where(and(eq(negotiationIssues.id, issueId), eq(negotiationIssues.orgId, orgId), eq(negotiationIssues.negotiationId, negotiationId)));
  if (!row) throw notFound('Issue');
  if (!row.isCurrent) {
    throw new AppError('STALE_VERSION', 'This issue has already been updated. Reload and try again.', 409);
  }
  return row;
}

async function versionIssue(tx, orgId, negotiationId, issueId, patch) {
  await getNegotiationForOrg(tx, orgId, negotiationId);
  const current = await loadCurrentForUpdate(tx, orgId, negotiationId, issueId);

  const merged = {
    issueKey: current.issueKey, // never changes across versions — it's the identity
    valueKind: patch.valueKind ?? current.valueKind,
    direction: patch.direction ?? current.direction,
    unitCode: 'unitCode' in patch ? patch.unitCode : current.unitCode,
    currency: 'currency' in patch ? patch.currency : current.currency,
    valueScale: patch.valueScale ?? current.valueScale,
    quotedValue: 'quotedValue' in patch ? patch.quotedValue : current.quotedValue,
    targetValue: patch.targetValue ?? current.targetValue,
    walkAwayValue: patch.walkAwayValue ?? current.walkAwayValue,
    weightBp: patch.weightBp ?? current.weightBp,
    concessionBudget: patch.concessionBudget ?? current.concessionBudget,
    notes: 'notes' in patch ? patch.notes : current.notes,
  };

  validateFavorableSide(merged);
  // concessionUsed carries forward unchanged into the new version — a
  // lowered budget below what's already been used would violate
  // concessionUsedWithinBudget at the database. Caught here as a 422
  // rather than surfacing as a raw constraint violation.
  if (merged.concessionBudget < current.concessionUsed) {
    throw new AppError(
      'CONCESSION_BUDGET_BELOW_USED',
      `concessionBudget cannot be lowered below the ${current.concessionUsed} already used.`,
      422,
    );
  }

  await tx.update(negotiationIssues)
    .set({ isCurrent: false, supersededAt: new Date() })
    .where(eq(negotiationIssues.id, current.id));

  const [row] = await tx.insert(negotiationIssues).values({
    orgId,
    negotiationId,
    version: current.version + 1,
    concessionUsed: current.concessionUsed,
    ...merged,
  }).returning();
  return row;
}

export async function replaceIssue(tx, orgId, negotiationId, issueId, body) {
  return versionIssue(tx, orgId, negotiationId, issueId, body);
}

export async function patchIssue(tx, orgId, negotiationId, issueId, body) {
  return versionIssue(tx, orgId, negotiationId, issueId, body);
}

/** Retires the issue with no replacement — it drops out of the active set. */
export async function deleteIssue(tx, orgId, negotiationId, issueId) {
  await getNegotiationForOrg(tx, orgId, negotiationId);
  const current = await loadCurrentForUpdate(tx, orgId, negotiationId, issueId).catch((err) => {
    // DELETE is idempotent-flavored: "already gone" (stale/retired) reads
    // the same as "not found" here, unlike PATCH/PUT where a client
    // editing a stale version needs to know to reload.
    if (err instanceof AppError && err.code === 'STALE_VERSION') throw notFound('Issue');
    throw err;
  });
  await tx.update(negotiationIssues)
    .set({ isCurrent: false, supersededAt: new Date() })
    .where(eq(negotiationIssues.id, current.id));
  return current;
}
