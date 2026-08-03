// apps/api/services/negotiations.js
//
// Every function takes `tx` — callers are always inside a
// `req.withOrg(...)` unit of work (or the org-scoped transaction commit 6
// already opens for reissue-access). See middleware/buyerSession.js on
// why nesting withOrgContext calls is a pool-exhaustion bug.

import { eq, and, isNull, desc, count } from 'drizzle-orm';
import { negotiations, supplierContacts } from '../db/schema.js';
import { AppError, notFound } from '../lib/errors.js';
import {
  DEFAULT_CURRENCY,
  DEFAULT_PLANNED_ROUNDS,
  DEFAULT_POLICY_PROFILE,
  defaultDeadlineAt,
} from '@procurebot/shared';
import { createAccessToken } from './supplierAccess.js';

/**
 * Scoped by org_id AND id in the query itself (tenant-isolation rule 3 —
 * fetch-then-check is not isolation). A negotiation in another org, or a
 * soft-deleted one, is indistinguishable from a nonexistent id: both
 * throw the same 404. Every child route (issues, messages) resolves the
 * parent through this first, so a soft-deleted negotiation's children
 * 404 too, not just the negotiation itself.
 */
export async function getNegotiationForOrg(tx, orgId, negotiationId) {
  const [negotiation] = await tx.select().from(negotiations)
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId), isNull(negotiations.deletedAt)));
  if (!negotiation) throw notFound('Negotiation');
  return negotiation;
}

/**
 * The two supplier-identity fields the buyer UI needs.
 *
 * The negotiations row carries only `supplierContactId`, so a dashboard
 * built on it could show a uuid and nothing else — "who am I negotiating
 * with" is not answerable from the row alone. createNegotiation already
 * resolves the contact; this is the read side of the same join.
 *
 * Deliberately two scalar fields rather than a nested `supplier` object:
 * they are display columns in a dense table, and flattening keeps the
 * list payload the same shape as the detail payload.
 */
const supplierFields = {
  supplierCompanyName: supplierContacts.companyName,
  supplierEmail: supplierContacts.email,
};

/**
 * Like getNegotiationForOrg but with supplier identity joined on, for
 * the routes that render. Services doing an existence/ownership check
 * keep using the bare version — they have no use for the join and it
 * would make every child route pay for it.
 */
export async function getNegotiationWithSupplier(tx, orgId, negotiationId) {
  const [row] = await tx.select({ n: negotiations, ...supplierFields })
    .from(negotiations)
    .innerJoin(supplierContacts, and(
      eq(supplierContacts.id, negotiations.supplierContactId),
      eq(supplierContacts.orgId, negotiations.orgId),
    ))
    .where(and(
      eq(negotiations.id, negotiationId),
      eq(negotiations.orgId, orgId),
      isNull(negotiations.deletedAt),
    ));
  if (!row) throw notFound('Negotiation');
  return { ...row.n, supplierCompanyName: row.supplierCompanyName, supplierEmail: row.supplierEmail };
}

export async function listNegotiations(tx, orgId, { status, limit, offset }) {
  const conditions = [eq(negotiations.orgId, orgId), isNull(negotiations.deletedAt)];
  if (status) conditions.push(eq(negotiations.status, status));
  const rows = await tx.select({ n: negotiations, ...supplierFields })
    .from(negotiations)
    .innerJoin(supplierContacts, and(
      eq(supplierContacts.id, negotiations.supplierContactId),
      eq(supplierContacts.orgId, negotiations.orgId),
    ))
    .where(and(...conditions))
    .orderBy(desc(negotiations.createdAt))
    .limit(limit)
    .offset(offset);
  const [{ value: total }] = await tx.select({ value: count() }).from(negotiations).where(and(...conditions));
  return {
    rows: rows.map((r) => ({
      ...r.n,
      supplierCompanyName: r.supplierCompanyName,
      supplierEmail: r.supplierEmail,
    })),
    total,
  };
}

async function upsertSupplierContact(tx, orgId, { supplierEmail, supplierCompanyName }) {
  const [existing] = await tx.select().from(supplierContacts)
    .where(and(eq(supplierContacts.orgId, orgId), eq(supplierContacts.email, supplierEmail)));
  if (existing) return existing;
  const companyName = supplierCompanyName || supplierEmail.split('@')[1] || 'Unknown Supplier';
  const [created] = await tx.insert(supplierContacts).values({
    orgId,
    email: supplierEmail,
    companyName,
  }).returning();
  return created;
}

export async function createNegotiation(tx, orgId, createdByUserId, body) {
  const supplier = await upsertSupplierContact(tx, orgId, body);
  const [negotiation] = await tx.insert(negotiations).values({
    orgId,
    createdByUserId,
    supplierContactId: supplier.id,
    name: body.name,
    itemName: body.itemName,
    itemDescription: body.itemDescription ?? null,
    supplierRepresentativeName: body.supplierRepresentativeName ?? null,
    currency: body.currency || DEFAULT_CURRENCY,
    deadlineAt: body.deadlineAt || defaultDeadlineAt(),
    plannedRounds: body.plannedRounds || DEFAULT_PLANNED_ROUNDS,
    policyProfile: body.policyProfile || DEFAULT_POLICY_PROFILE,
  }).returning();
  return { negotiation, supplier };
}

// The editable field set only — see schemas/negotiations.js's comment on
// why status/roundNumber/pendingMessageId/openedAt/concludedAt/
// utilityAtAllFloorsBp are never accepted here.
function editablePatch(body) {
  const patch = {};
  for (const key of ['name', 'itemName', 'itemDescription', 'supplierRepresentativeName', 'deadlineAt', 'plannedRounds', 'policyProfile']) {
    if (key in body) patch[key] = body[key];
  }
  return patch;
}

export async function replaceNegotiation(tx, orgId, negotiationId, body) {
  await getNegotiationForOrg(tx, orgId, negotiationId); // 404 before any write
  const [updated] = await tx.update(negotiations).set(editablePatch(body))
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)))
    .returning();
  return updated;
}

export async function patchNegotiation(tx, orgId, negotiationId, body) {
  await getNegotiationForOrg(tx, orgId, negotiationId);
  const [updated] = await tx.update(negotiations).set(editablePatch(body))
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)))
    .returning();
  return updated;
}

/**
 * Clear escalation and put the negotiation back in play.
 *
 * services/botTurn.js sets `status='escalated'` plus the escalation
 * columns when a turn stops and wants a human. This is the only way back
 * out, and it has two callers by design:
 *
 *   - POST /negotiations/:id/resume — the buyer says "carry on".
 *   - The buyer posting their own message. Having intervened, they have
 *     already done the thing the escalation was asking for, and leaving
 *     the banner up afterwards would train them to ignore it.
 *
 * Scoped to `status='escalated'` so it can never disturb a draft, a
 * closed negotiation, or one waiting on the supplier. Returns null when
 * nothing was escalated, which callers treat as a no-op rather than an
 * error — resuming a non-escalated negotiation is harmless.
 */
export async function clearEscalation(tx, orgId, negotiationId) {
  const [row] = await tx.update(negotiations).set({
    status: 'active',
    escalatedAt: null,
    escalationReason: null,
    escalationDetail: null,
    updatedAt: new Date(),
  }).where(and(
    eq(negotiations.id, negotiationId),
    eq(negotiations.orgId, orgId),
    eq(negotiations.status, 'escalated'),
  )).returning();
  return row ?? null;
}

/**
 * The explicit "resume" action. 404s for another org's negotiation via
 * getNegotiationForOrg before touching anything.
 */
export async function resumeNegotiation(tx, orgId, negotiationId) {
  const negotiation = await getNegotiationForOrg(tx, orgId, negotiationId);
  if (negotiation.status === 'closed') {
    throw new AppError('ALREADY_CLOSED', 'This negotiation is already closed.', 409);
  }
  const resumed = await clearEscalation(tx, orgId, negotiationId);
  return resumed ?? negotiation;
}

/**
 * Shared by the explicit close route and soft-delete — closing sets
 * status + outcomeReason together (outcomeReasonOnlyWhenClosed is a
 * CHECK constraint) and clears pendingMessageId first
 * (noPendingWhileClosed forbids a closed negotiation with a pending
 * reply outstanding).
 */
async function closeNegotiationRow(tx, orgId, negotiationId, { outcomeReason, actorUserId, deletedAt }) {
  const negotiation = await getNegotiationForOrg(tx, orgId, negotiationId);
  if (negotiation.status === 'closed' && !deletedAt) {
    throw new AppError('ALREADY_CLOSED', 'This negotiation is already closed.', 409);
  }
  const [updated] = await tx.update(negotiations).set({
    status: 'closed',
    outcomeReason,
    pendingMessageId: null,
    pendingReplyAt: null,
    concludedAt: negotiation.concludedAt ?? new Date(),
    concludedByActorType: negotiation.concludedAt ? negotiation.concludedByActorType : 'user',
    concludedByUserId: negotiation.concludedAt ? negotiation.concludedByUserId : actorUserId,
    ...(deletedAt ? { deletedAt } : {}),
  })
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)))
    .returning();
  return updated;
}

export async function closeNegotiation(tx, orgId, negotiationId, outcomeReason, actorUserId) {
  return closeNegotiationRow(tx, orgId, negotiationId, { outcomeReason, actorUserId });
}

/** Soft delete: closes (outcome 'abandoned' if not already concluded) and marks deletedAt — see plan decision. */
export async function softDeleteNegotiation(tx, orgId, negotiationId, actorUserId) {
  const negotiation = await getNegotiationForOrg(tx, orgId, negotiationId);
  const outcomeReason = negotiation.status === 'closed' ? negotiation.outcomeReason : 'abandoned';
  return closeNegotiationRow(tx, orgId, negotiationId, { outcomeReason, actorUserId, deletedAt: new Date() });
}

/**
 * Draft -> awaiting_supplier. Creates the supplier's access token+code
 * (services/supplierAccess.js) in the same transaction, so a negotiation
 * never ends up "sent" with no way for the supplier to reach it.
 */
export async function sendNegotiation(tx, orgId, negotiationId) {
  const negotiation = await getNegotiationForOrg(tx, orgId, negotiationId);
  if (negotiation.status !== 'draft') {
    throw new AppError('NOT_DRAFT', 'Only a draft negotiation can be sent.', 409);
  }
  const [updated] = await tx.update(negotiations).set({
    status: 'awaiting_supplier',
    openedAt: new Date(),
  }).where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId))).returning();

  const access = await createAccessToken(tx, {
    orgId,
    negotiationId,
    supplierContactId: negotiation.supplierContactId,
  });

  return { negotiation: updated, access };
}
