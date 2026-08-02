// apps/api/services/messages.js
//
// Buyer-side message CRUD. Only buyer-authored messages (role='buyer')
// can be edited or deleted here — a supplier's or the bot's turn is part
// of the negotiation record and immutable from this side, same spirit as
// negotiation_issues' versioning: history doesn't get silently rewritten.
// The audience-scoped visible_at filter (commit 8's
// listMessagesForAudience) is what the SUPPLIER sees; this file is the
// buyer's unfiltered view, per plan §7.

import { eq, and, asc } from 'drizzle-orm';
import { messages } from '../db/schema.js';
import { AppError, notFound } from '../lib/errors.js';
import { getNegotiationForOrg } from './negotiations.js';

export async function listMessages(tx, orgId, negotiationId, { limit, offset }) {
  await getNegotiationForOrg(tx, orgId, negotiationId);
  return tx.select().from(messages)
    .where(and(eq(messages.negotiationId, negotiationId), eq(messages.orgId, orgId)))
    .orderBy(asc(messages.visibleAt), asc(messages.seq))
    .limit(limit)
    .offset(offset);
}

export async function getMessage(tx, orgId, negotiationId, messageId) {
  await getNegotiationForOrg(tx, orgId, negotiationId);
  const [row] = await tx.select().from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.orgId, orgId), eq(messages.negotiationId, negotiationId)));
  if (!row) throw notFound('Message');
  return row;
}

export async function createMessage(tx, orgId, negotiationId, userId, content) {
  const negotiation = await getNegotiationForOrg(tx, orgId, negotiationId);
  if (negotiation.status === 'closed') {
    throw new AppError('NEGOTIATION_CLOSED', 'This negotiation is closed.', 409);
  }
  const [row] = await tx.insert(messages).values({
    orgId,
    negotiationId,
    role: 'buyer',
    authorUserId: userId,
    content,
    isPending: false,
    visibleAt: new Date(),
  }).returning();
  return row;
}

async function loadBuyerAuthoredMessage(tx, orgId, negotiationId, messageId) {
  const row = await getMessage(tx, orgId, negotiationId, messageId);
  if (row.role !== 'buyer') {
    throw new AppError('MESSAGE_IMMUTABLE', 'Only buyer messages can be edited or deleted.', 409);
  }
  return row;
}

export async function updateMessage(tx, orgId, negotiationId, messageId, content) {
  await loadBuyerAuthoredMessage(tx, orgId, negotiationId, messageId);
  const [updated] = await tx.update(messages).set({ content })
    .where(and(eq(messages.id, messageId), eq(messages.orgId, orgId), eq(messages.negotiationId, negotiationId)))
    .returning();
  return updated;
}

export async function deleteMessage(tx, orgId, negotiationId, messageId) {
  await loadBuyerAuthoredMessage(tx, orgId, negotiationId, messageId);
  const deleted = await tx.delete(messages)
    .where(and(eq(messages.id, messageId), eq(messages.orgId, orgId), eq(messages.negotiationId, negotiationId)))
    .returning();
  if (deleted.length === 0) throw notFound('Message');
  return deleted[0];
}
