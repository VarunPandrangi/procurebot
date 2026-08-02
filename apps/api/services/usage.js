// apps/api/services/usage.js
//
// apps/api/CLAUDE.md: "Every LLM call writes a usage_events row. That
// table is the basis for billing, so a call that skips it is a revenue
// bug." This is the one function that writes it, so there is a single
// place to audit that claim.
//
// recordUsage never throws. A failed usage write must not roll back a
// successful extraction or lose a rendered message — losing the billing
// row is a revenue bug, but losing the negotiation turn is a product
// bug, and between the two the billing row is the one that can be
// reconciled afterwards from extractions/message_renditions, both of
// which carry provider, model and timestamps.

import { usageEvents } from '../db/schema.js';

/**
 * @param tx      org-scoped transaction
 * @param purpose 'extraction' | 'rendering' — what the call was for
 * @param status  'succeeded' | 'failed'
 */
export async function recordUsage(tx, {
  orgId,
  negotiationId = null,
  policyDecisionId = null,
  purpose,
  provider,
  model,
  promptTokens = null,
  completionTokens = null,
  keySource = 'platform',
  latencyMs = null,
  status,
  errorCode = null,
}) {
  try {
    const [row] = await tx.insert(usageEvents).values({
      orgId,
      negotiationId,
      policyDecisionId,
      purpose,
      provider,
      model,
      promptTokens,
      completionTokens,
      // Cost is left at the column default rather than guessed from a
      // hardcoded price table: a wrong number in a billing table is worse
      // than a null one, and per-provider pricing belongs with the
      // subscription work, not here.
      keySource,
      latencyMs,
      status,
      errorCode,
    }).returning({ id: usageEvents.id });
    return row?.id ?? null;
  } catch (err) {
    // Deliberately swallowed, with the reason: see the file header. Not
    // an empty catch — CLAUDE.md forbids those.
    // eslint-disable-next-line no-console
    console.error('[usage] failed to record a usage event:', err.message);
    return null;
  }
}
