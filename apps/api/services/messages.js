// apps/api/services/messages.js
//
// Buyer-side message CRUD. Only buyer-authored messages (role='buyer')
// can be edited or deleted here — a supplier's or the bot's turn is part
// of the negotiation record and immutable from this side, same spirit as
// negotiation_issues' versioning: history doesn't get silently rewritten.
// The audience-scoped visible_at filter (commit 8's
// listMessagesForAudience) is what the SUPPLIER sees; this file is the
// buyer's unfiltered view, per plan §7.

import { eq, and } from 'drizzle-orm';
import { messages } from '../db/schema.js';
import { AppError, notFound } from '../lib/errors.js';
import { getNegotiationForOrg, clearEscalation } from './negotiations.js';
import { listMessagesForAudience } from '../db/queries/messages.js';

// The buyer's view is 'everything' — db/queries/messages.js's shared
// audience predicate, called with audience: 'buyer' so this file and
// routes/supplier/negotiation.js can never drift on what the filter
// actually is, even though they don't share a route handler.
export async function listMessages(tx, orgId, negotiationId, { limit, offset }) {
  await getNegotiationForOrg(tx, orgId, negotiationId);
  return listMessagesForAudience(tx, { orgId, negotiationId, audience: 'buyer', limit, offset });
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

  // The buyer writing their own message IS the intervention an escalation
  // was asking for, so it clears the flag. Leaving the banner up after
  // the buyer has already acted is how a critical state becomes
  // background noise they learn to click past. No-op when not escalated.
  if (negotiation.status === 'escalated') {
    await clearEscalation(tx, orgId, negotiationId);
  }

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
