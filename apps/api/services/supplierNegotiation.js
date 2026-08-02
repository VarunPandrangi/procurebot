// apps/api/services/supplierNegotiation.js
//
// The supplier's own view of their one negotiation. Every function is
// called with { orgId, negotiationId } already resolved by
// middleware/supplierSession.js from the session row — never from a
// param this file or its callers read. See that middleware's header for
// why there is structurally nowhere for a supplier-supplied id to enter.
//
// getNegotiationForSupplier deliberately returns a NARROW field set. The
// full negotiations row (and negotiation_issues entirely) carries the
// buyer's target and walk-away values — docs/NEGOTIATION-ENGINE.md's
// core guardrail is that those numbers "exist only in the database" and
// are never placed in anything sent to the counterparty. There is no
// supplier route for negotiation_issues at all (routes/supplier/ has no
// issues.js); this function is the other half of that guarantee — even
// the negotiation record itself is trimmed before a supplier can see it.

import { eq, and } from 'drizzle-orm';
import { negotiations, organizations, supplierContacts, messages } from '../db/schema.js';
import { AppError, notFound } from '../lib/errors.js';
import { listMessagesForAudience } from '../db/queries/messages.js';

export async function getNegotiationForSupplier(tx, { orgId, negotiationId }) {
  const [row] = await tx.select({
    id: negotiations.id,
    itemName: negotiations.itemName,
    itemDescription: negotiations.itemDescription,
    currency: negotiations.currency,
    status: negotiations.status,
    deadlineAt: negotiations.deadlineAt,
    buyerCompanyName: organizations.name,
    supplierCompanyName: supplierContacts.companyName,
    pendingReplyAt: negotiations.pendingReplyAt,
  })
    .from(negotiations)
    .innerJoin(organizations, eq(organizations.id, negotiations.orgId))
    .innerJoin(supplierContacts, eq(supplierContacts.id, negotiations.supplierContactId))
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)));
  if (!row) throw notFound('Negotiation');
  // pendingReplyAt is the buyer's countdown (plan §7) — a supplier
  // learning exactly when a bot reply is scheduled is the same leak the
  // audience-scoped message filter exists to prevent, so it's read above
  // for nothing but this omission to be explicit, not left out by
  // accident of forgetting to select it.
  const { pendingReplyAt: _omitted, ...supplierSafe } = row;
  return supplierSafe;
}

export async function listMessagesForSupplier(tx, { orgId, negotiationId }, { limit, offset } = {}) {
  // Confirms the negotiation is still this org's/still resolvable before
  // listing — mirrors getNegotiationForOrg's shape on the buyer side,
  // without exposing more than getNegotiationForSupplier already permits.
  const [exists] = await tx.select({ id: negotiations.id }).from(negotiations)
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)));
  if (!exists) throw notFound('Negotiation');
  return listMessagesForAudience(tx, { orgId, negotiationId, audience: 'supplier', limit, offset });
}

export async function createSupplierMessage(tx, { orgId, negotiationId, supplierContactId }, content) {
  const [negotiation] = await tx.select({ status: negotiations.status }).from(negotiations)
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)));
  if (!negotiation) throw notFound('Negotiation');
  if (negotiation.status === 'closed') {
    throw new AppError('NEGOTIATION_CLOSED', 'This negotiation is closed.', 409);
  }
  const [row] = await tx.insert(messages).values({
    orgId,
    negotiationId,
    role: 'supplier',
    authorSupplierContactId: supplierContactId,
    content,
    isPending: false,
    visibleAt: new Date(),
  }).returning();
  return row;
}
