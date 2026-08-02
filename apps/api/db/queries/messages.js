// apps/api/db/queries/messages.js
//
// ONE query function for the audience-scoped visible_at filter
// (docs/NEGOTIATION-ENGINE.md's "audience-scoped visible_at filter": the
// buyer sees a pending reply and its countdown, the supplier does not).
// routes/buyer/messages.js and routes/supplier/negotiation.js do not
// share a handler — CLAUDE.md and .claude/rules/tenant-isolation.md are
// both explicit that buyer and supplier routes stay separate — but they
// MUST share this predicate. Duplicating it across two files is exactly
// how the two audiences would silently drift and a pending bot reply
// would leak to the supplier before the buyer has seen or intervened on
// it. Every caller of this function is scoped by org_id AND
// negotiation_id, sourced from req.ctx by the caller, never from a
// param this file reads itself.

import { eq, and, lte, or, ne, asc } from 'drizzle-orm';
import { messages } from '../schema.js';

/**
 * `audience` is `'buyer'` (everything) or `'supplier'` (only messages
 * whose visible_at has arrived, and never a bot reply still marked
 * pending — a bot message becomes visible to the supplier only once
 * it's no longer the one the buyer might still intervene on). `limit`/
 * `offset` are optional; omitted entirely returns every matching row.
 */
export async function listMessagesForAudience(tx, { orgId, negotiationId, audience, limit, offset }) {
  const conditions = [eq(messages.negotiationId, negotiationId), eq(messages.orgId, orgId)];

  if (audience === 'supplier') {
    conditions.push(lte(messages.visibleAt, new Date()));
    conditions.push(or(ne(messages.role, 'bot'), eq(messages.isPending, false)));
  }

  let query = tx.select().from(messages)
    .where(and(...conditions))
    .orderBy(asc(messages.visibleAt), asc(messages.seq));

  if (typeof limit === 'number') query = query.limit(limit);
  if (typeof offset === 'number') query = query.offset(offset);

  return query;
}
