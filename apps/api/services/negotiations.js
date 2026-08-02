// apps/api/services/negotiations.js
//
// Minimal now — just enough for commit 6's reissue-access action to look
// up a negotiation by (orgId, id). Commit 7 builds this out into full
// CRUD; this function stays and gets reused rather than duplicated.

import { eq, and, isNull } from 'drizzle-orm';
import { negotiations } from '../db/schema.js';
import { notFound } from '../lib/errors.js';

/**
 * Scoped by org_id AND id in the query itself (tenant-isolation rule 3 —
 * fetch-then-check is not isolation). A negotiation in another org, or a
 * soft-deleted one, is indistinguishable from a nonexistent id: both
 * throw the same 404.
 */
export async function getNegotiationForOrg(tx, orgId, negotiationId) {
  const [negotiation] = await tx.select().from(negotiations)
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId), isNull(negotiations.deletedAt)));
  if (!negotiation) throw notFound('Negotiation');
  return negotiation;
}
