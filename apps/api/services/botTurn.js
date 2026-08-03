// apps/api/services/botTurn.js
//
// The orchestrator. Wires the five stages into one turn:
//
//   release pending -> extract -> state -> policy -> render -> validate
//   -> persist with visible_at -> emit to the buyer room only
//
// Exported as a plain awaitable function rather than living in the route
// handler, for two reasons: the route calls it fire-and-forget after
// responding (a supplier's POST must not wait on two model calls), and a
// test can await it directly instead of racing a timer.
//
// ---------------------------------------------------------------------
// WHAT THIS FUNCTION WILL NOT DO
// ---------------------------------------------------------------------
//
// It never sends anything to the supplier on a failure path. Extraction
// failure, an undecidable policy state, and three rejected renditions all
// end the same way: a needs-review record for the buyer and silence
// toward the counterparty. docs/AUDIT.md N9 measured 21% of production
// bot turns being an error string delivered to the supplier; the shapes
// that allowed it are gone (stage 1 and stage 4 failure variants carry no
// text at all), and this function adds no new way to reintroduce it.
//
// ---------------------------------------------------------------------
// TRANSACTIONS
// ---------------------------------------------------------------------
//
// No transaction spans a model call. Each stage gets its own short unit
// of work via `runInOrg`, per middleware/buyerSession.js's rule about
// exhausting the pool. The cost is that a crash mid-turn can leave a
// persisted policy_decision with no message — recoverable and visible,
// which is the right side of the trade for a system whose alternative is
// holding a pooled connection for three minutes.

import { and, eq, lte, ne } from 'drizzle-orm';
import { withOrgContext } from '../db/client.js';
import {
  messages, negotiations, auditLog, policyDecisions,
} from '../db/schema.js';
import { buildState } from './negotiation-state/index.js';
import { decide } from './policy/index.js';
import { persistDecision } from './policy/persist.js';
import { extractMessage } from './extraction/index.js';
import { renderMove } from './rendering/index.js';
import { visibleAtFor } from './rendering/delay.js';
import { buyerRoom } from '../sockets/rooms.js';
import { emitNewMessage } from '../sockets/emit.js';

/**
 * How many recent turns the renderer is shown for context. Bounded on
 * purpose: docs/AUDIT.md §2.5 found the legacy system re-sending the
 * entire transcript every turn, making token cost quadratic in
 * conversation length and eventually blowing the context window — which
 * then produced the error string it sent to the supplier.
 */
const RENDER_CONTEXT_TURNS = 6;

/**
 * Terminal moves close the negotiation. They are delivered with no delay
 * so that `status` and `pendingMessageId` never have to disagree:
 * db/schema.js's noPendingWhileClosed CHECK forbids a closed negotiation
 * with a pending message, and outcomeReasonOnlyWhenClosed ties
 * outcomeReason to status. Delaying a terminal message would mean either
 * holding the close until release (leaving a closed-in-fact negotiation
 * looking open) or violating the CHECK. Immediate delivery keeps both
 * constraints satisfiable in one write.
 */
const TERMINAL_MOVES = new Set(['accept', 'walk_away']);

const OUTCOME_FOR_MOVE = { accept: 'concluded', walk_away: 'walked_away' };

/**
 * Make any bot message whose delay has elapsed visible, and clear the
 * negotiation's pending pointers.
 *
 * Runs at the START of every turn rather than on a scheduler, matching
 * db/schema.js's "polling, not a queue" decision. It is also what keeps
 * the messages_one_pending_bot_message_idx partial unique index
 * satisfiable: without it, turn 1's message stays pending forever and
 * turn 2's insert fails with a unique violation. That is a bug a
 * single-turn test cannot see, which is why test/bot-turn.test.js runs
 * two consecutive turns.
 */
export async function releaseDuePendingMessages({ orgId, negotiationId, io, now = new Date() }) {
  const released = await withOrgContext(orgId, async (tx) => {
    const rows = await tx.update(messages)
      .set({ isPending: false })
      .where(and(
        eq(messages.orgId, orgId),
        eq(messages.negotiationId, negotiationId),
        eq(messages.role, 'bot'),
        eq(messages.isPending, true),
        lte(messages.visibleAt, now),
      ))
      .returning();

    if (rows.length > 0) {
      await tx.update(negotiations)
        .set({ pendingMessageId: null, pendingReplyAt: null, updatedAt: new Date() })
        .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)));
    }
    return rows;
  });

  // Now that they are no longer pending, the supplier may see them —
  // emitNewMessage applies the same audience predicate as the REST query,
  // so this is the moment the message legitimately reaches both rooms.
  for (const row of released) emitNewMessage(io, row);
  return released;
}

/**
 * Record that this turn needs a human — durably.
 *
 * The audit_log row is the history; the columns on `negotiations` are the
 * CURRENT state, and they are what makes escalation survivable. Before
 * these existed, a needs_review outcome reached the buyer only as a
 * socket event to a room they were probably not in — the supplier replies
 * whenever they reply, so the buyer is usually away — and a refresh
 * erased it. Both writes happen in one transaction so an escalated
 * negotiation always has the audit row explaining it.
 *
 * status moves to 'escalated'. That value has been in the enum since the
 * first migration and nothing ever set it.
 */
async function recordNeedsReview(orgId, negotiationId, reason, detail) {
  await withOrgContext(orgId, async (tx) => {
    await tx.insert(auditLog).values({
      orgId,
      actorType: 'system',
      action: 'bot_turn.needs_review',
      targetType: 'negotiation',
      targetId: negotiationId,
      after: { reason, ...detail },
    });

    await tx.update(negotiations).set({
      status: 'escalated',
      escalatedAt: new Date(),
      escalationReason: reason,
      escalationDetail: detail,
      updatedAt: new Date(),
    }).where(and(
      eq(negotiations.id, negotiationId),
      eq(negotiations.orgId, orgId),
      // Never reopen a closed negotiation. noPendingWhileClosed and
      // outcomeReasonOnlyWhenClosed both key off `status`, and moving a
      // closed row to 'escalated' would strand a non-null outcomeReason
      // and violate the CHECK.
      ne(negotiations.status, 'closed'),
    ));
  });
}

// Clearing escalation lives in services/negotiations.js#clearEscalation.
// The direction is deliberate: this module only ever SETS escalation, and
// the two places that clear it — the explicit resume action and the buyer
// simply replying themselves — are both ordinary negotiation
// transitions.

/**
 * Tell the buyer — and only the buyer — that this turn needs a human.
 * Emitted to the buyer room, which the supplier is structurally unable to
 * join (sockets/index.js derives room names server-side per audience).
 */
function emitNeedsReview(io, negotiationId, payload) {
  if (!io) return;
  io.to(buyerRoom(negotiationId)).emit('needs_review', { negotiationId, ...payload });
}

/**
 * Run one bot turn in response to a supplier message.
 *
 * @returns {{status:'sent'|'needs_review'|'skipped', ...}} — never text.
 */
export async function runBotTurn({
  orgId,
  negotiationId,
  triggerMessageId,
  io = null,
  now = new Date(),
  llm,
  providerConfig,
  random = Math.random,
}) {
  const runInOrg = (fn) => withOrgContext(orgId, fn);

  // ---- 0. Release anything already due, so the pending index is free.
  await releaseDuePendingMessages({ orgId, negotiationId, io, now });

  const [negotiation] = await runInOrg((tx) => tx.select().from(negotiations)
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId))));

  if (!negotiation || negotiation.deletedAt || negotiation.status === 'closed') {
    return { status: 'skipped', reason: 'negotiation_not_open' };
  }
  // One pending bot reply at a time is the schema's hard invariant. If
  // one is still in its delay window, this turn is not started at all —
  // attempting it would race the partial unique index.
  if (negotiation.pendingMessageId) {
    return { status: 'skipped', reason: 'reply_already_pending' };
  }

  // ---- 1. EXTRACT ---------------------------------------------------
  const extraction = await extractMessage({
    runInOrg, orgId, negotiationId, sourceMessageId: triggerMessageId, llm, providerConfig,
  });

  if (!extraction.ok) {
    await recordNeedsReview(orgId, negotiationId, 'extraction_failed', {
      errorCode: extraction.errorCode, extractionId: extraction.extractionId,
    });
    emitNeedsReview(io, negotiationId, { reason: 'extraction_failed', errorCode: extraction.errorCode });
    // Nothing is sent. Stage 2 filters failed extractions out of state,
    // so the next turn does not read this as "the supplier said nothing".
    return { status: 'needs_review', reason: 'extraction_failed', errorCode: extraction.errorCode };
  }

  // ---- 2. STATE + 3. POLICY -----------------------------------------
  const roundNumber = negotiation.roundNumber + 1;
  const state = await runInOrg((tx) => buildState(tx, { orgId, negotiationId, now }));
  const decision = decide(state);

  const terminal = TERMINAL_MOVES.has(decision.move);
  const { visibleAt, delaySeconds } = terminal
    ? { visibleAt: now, delaySeconds: 0 }
    : visibleAtFor(decision.move, { now, random });

  const policyDecisionId = await runInOrg((tx) => persistDecision(tx, {
    orgId,
    negotiationId,
    roundNumber,
    decision,
    state,
    triggerMessageId,
    extractionId: extraction.extractionId,
    chosenDelaySeconds: decision.kind === 'review' ? null : delaySeconds,
  }));

  if (decision.kind === 'review') {
    await recordNeedsReview(orgId, negotiationId, 'policy_undecided', {
      rationaleCode: decision.rationaleCode,
      rationale: decision.rationale,
      policyDecisionId,
    });
    emitNeedsReview(io, negotiationId, { reason: 'policy_undecided', rationaleCode: decision.rationaleCode });
    // docs/NEGOTIATION-ENGINE.md: an undecidable state "is an error state
    // for human review, not a stall message."
    return { status: 'needs_review', reason: 'policy_undecided', policyDecisionId };
  }

  // ---- 4. RENDER + 5. VALIDATE --------------------------------------
  const recentTurns = await runInOrg((tx) => tx.select({
    role: messages.role, content: messages.content, seq: messages.seq,
  }).from(messages)
    .where(and(eq(messages.orgId, orgId), eq(messages.negotiationId, negotiationId)))
    .orderBy(messages.seq));

  const context = recentTurns.slice(-RENDER_CONTEXT_TURNS);
  const lastSupplier = [...recentTurns].reverse().find((m) => m.role === 'supplier');

  // Numbers the supplier themselves put on the table may be repeated
  // back; everything else must be sanctioned by the decision.
  const quotableValues = [];
  for (const issue of state.issues) {
    const theirValue = state.positions[issue.issueKey]?.theirValue;
    if (theirValue !== null && theirValue !== undefined) {
      quotableValues.push({ value: theirValue, valueScale: issue.valueScale });
    }
  }

  const rendered = await renderMove({
    runInOrg,
    orgId,
    policyDecisionId,
    decision,
    issues: state.issues,
    supplierLastMessageLength: lastSupplier ? lastSupplier.content.length : null,
    quotableValues,
    recentTurns: context,
    llm,
    providerConfig,
    random,
    now,
    // Drawn once above and already persisted on the policy decision.
    schedule: { visibleAt, delaySeconds },
  });

  if (!rendered.ok) {
    await recordNeedsReview(orgId, negotiationId, 'render_failed', {
      renderReason: rendered.reason,
      policyDecisionId,
      attempts: rendered.attempts,
      // The buyer's first question is "what was it trying to say?" — the
      // move and its rationale are the answer, and they are already
      // decided and persisted. Carrying them here means the UI can state
      // the pending decision without a second round trip.
      move: decision.move,
      rationaleCode: decision.rationaleCode,
      rationale: decision.rationale,
    });
    emitNeedsReview(io, negotiationId, {
      reason: 'render_failed', renderReason: rendered.reason, policyDecisionId,
    });
    // Two failed regenerations, or a provider outage. The buyer is told;
    // the supplier sees nothing at all.
    return { status: 'needs_review', reason: 'render_failed', policyDecisionId, attempts: rendered.attempts };
  }

  // ---- 6. PERSIST + 7. EMIT -----------------------------------------
  const message = await runInOrg(async (tx) => {
    const [row] = await tx.insert(messages).values({
      orgId,
      negotiationId,
      role: 'bot',
      content: rendered.text,
      // Pending until its delay elapses. While pending it reaches the
      // buyer room only — sockets/emit.js and the audience-scoped REST
      // query both suppress a pending bot message for the supplier.
      isPending: !terminal,
      visibleAt: rendered.visibleAt,
    }).returning();

    const update = {
      roundNumber,
      updatedAt: new Date(),
      pendingMessageId: terminal ? null : row.id,
      pendingReplyAt: terminal ? null : rendered.visibleAt,
    };
    if (terminal) {
      // Both CHECK constraints satisfied in a single write: status and
      // outcomeReason move together, and pendingMessageId is null.
      update.status = 'closed';
      update.outcomeReason = OUTCOME_FOR_MOVE[decision.move];
      update.concludedAt = new Date();
      update.concludedByActorType = 'bot';
    }

    await tx.update(negotiations).set(update)
      .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)));

    // Close the loop: the decision now points at the message it produced,
    // so "why did the bot say this" is one join from any message.
    await tx.update(policyDecisions).set({ renderedMessageId: row.id })
      .where(and(
        eq(policyDecisions.id, policyDecisionId),
        eq(policyDecisions.orgId, orgId),
      ));

    return row;
  });

  emitNewMessage(io, message);

  return {
    status: 'sent',
    messageId: message.id,
    policyDecisionId,
    move: decision.move,
    visibleAt: rendered.visibleAt,
    delaySeconds: rendered.delaySeconds,
    attempts: rendered.attempts,
    roundNumber,
  };
}
