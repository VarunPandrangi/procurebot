// apps/api/test/bot-turn.test.js
//
// The orchestrator, against the real dev Postgres with injected fake
// models. runBotTurn is awaited directly rather than driven through the
// route, so nothing here races a timer.
//
// Two tests earn their place above the rest:
//
//   - "two consecutive turns" is what catches the pending-message unique
//     index. A single-turn test passes whether or not anything ever
//     clears isPending; the second turn is where the partial unique index
//     messages_one_pending_bot_message_idx fires.
//   - the failure-path tests assert on the SUPPLIER-VISIBLE message list,
//     not on the return value. What matters is not that the function
//     reported an error, it is that the counterparty saw nothing.

import { describe, test, expect, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { createApp } from '../app.js';
import { closeDb, withOrgContext } from '../db/client.js';
import {
  messages, negotiations, policyDecisions, messageRenditions, auditLog,
} from '../db/schema.js';
import { runBotTurn, releaseDuePendingMessages } from '../services/botTurn.js';
import { listMessagesForAudience } from '../db/queries/messages.js';
import { LlmError } from '../services/llmService.js';

const app = createApp();

afterAll(async () => {
  await closeDb();
});

function uniqueEmail(label) {
  return `${label}-${randomUUID().slice(0, 8)}@example.invalid`;
}

function cookieFrom(res) {
  const line = (res.headers['set-cookie'] || []).find((c) => c.startsWith('pb_session='));
  expect(line).toBeDefined();
  return line.split(';')[0];
}

const configured = {
  provider: 'deepseek', apiKey: 'test-key', model: 'deepseek-chat',
  keySource: 'platform', configured: true,
};

/**
 * A model that answers extraction with JSON and rendering with prose,
 * distinguished by whether the system prompt is the extraction one. Both
 * stages go through the same injected function in runBotTurn, so the fake
 * has to serve both.
 */
function fakeModel({ offeredPrice = '119.00', stance = 'flexible', renditions = null } = {}) {
  // Number-free by default: the REAL policy engine decides the move here,
  // and on an early round it picks `hold`, which sanctions no numbers at
  // all. A default rendition quoting a figure would be rejected as an
  // unsanctioned number and every test would fail for the wrong reason.
  const renderTexts = renditions ?? ['That does not work for us. Where can you move?'];
  let renderCall = 0;
  const seen = [];
  const fn = async ({ messages: msgs }) => {
    seen.push(msgs);
    const system = msgs.find((m) => m.role === 'system')?.content ?? '';
    if (system.includes('You extract structured data')) {
      return {
        text: JSON.stringify({ offeredPrice, currency: 'INR', stance, askedQuestion: false }),
        promptTokens: 100, completionTokens: 30, latencyMs: 10,
      };
    }
    const text = renderTexts[Math.min(renderCall, renderTexts.length - 1)];
    renderCall += 1;
    return { text, promptTokens: 80, completionTokens: 25, latencyMs: 10 };
  };
  fn.seen = seen;
  return fn;
}

async function fixture(label, { issueOverrides = {} } = {}) {
  const signup = await request(app).post('/api/auth/signup').send({
    email: uniqueEmail(label), password: 'correct horse battery staple', companyName: `${label} Co`,
  });
  const cookie = cookieFrom(signup);
  const orgId = signup.body.org.id;

  const neg = await request(app).post('/api/negotiations').set('Cookie', cookie).send({
    name: `${label} negotiation`, itemName: 'Widget', supplierEmail: uniqueEmail('supplier'),
  });
  const negotiationId = neg.body.id;

  await request(app).post(`/api/negotiations/${negotiationId}/issues`).set('Cookie', cookie).send({
    issueKey: 'unit_price',
    valueKind: 'money',
    direction: 'lower_is_better',
    currency: 'INR',
    valueScale: 2,
    targetValue: 10000,
    walkAwayValue: 12000,
    weightBp: 10000,
    concessionBudget: 2000,
    ...issueOverrides,
  });

  return { cookie, orgId, negotiationId };
}

/** A supplier turn, written directly so no bot turn is triggered by it. */
async function supplierSays(orgId, negotiationId, content) {
  const [row] = await withOrgContext(orgId, (tx) => tx.insert(messages).values({
    orgId, negotiationId, role: 'supplier', content, isPending: false, visibleAt: new Date(),
  }).returning());
  return row;
}

function supplierView(orgId, negotiationId) {
  return withOrgContext(orgId, (tx) =>
    listMessagesForAudience(tx, { orgId, negotiationId, audience: 'supplier' }));
}

function buyerView(orgId, negotiationId) {
  return withOrgContext(orgId, (tx) =>
    listMessagesForAudience(tx, { orgId, negotiationId, audience: 'buyer' }));
}

/**
 * A minimal socket.io stand-in that records every (room, event) pair, so
 * the audience assertions test where a message went rather than merely
 * that emit was called.
 */
function fakeIo(sink) {
  return {
    to(room) {
      return {
        emit(evt, payload) {
          sink.push({ room, evt, payload });
        },
      };
    },
  };
}

/**
 * Backdate a bot message so its delay has genuinely elapsed.
 *
 * Necessary because two different clocks are involved: releaseDuePendingMessages
 * takes a `now` for deciding WHICH messages are due, but
 * listMessagesForAudience filters on the DATABASE's now(). Passing a
 * future `now` releases the pending flag while the audience query still
 * considers the message unpublished, so a test that fakes the clock only
 * on one side proves nothing. Moving visible_at into the past makes both
 * clocks agree, which is also what actually happens in production.
 */
async function backdate(orgId, messageId) {
  await withOrgContext(orgId, (tx) => tx.update(messages)
    .set({ visibleAt: new Date(Date.now() - 1000) })
    .where(eq(messages.id, messageId)));
}

describe('a successful turn', () => {
  test('extracts, decides, renders, persists a delayed pending message and records the chain', async () => {
    const f = await fixture('TurnHappy');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');

    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: fakeModel(),
    });

    expect(result.status).toBe('sent');
    expect(result.roundNumber).toBe(1);
    expect(result.delaySeconds).toBeGreaterThan(0);

    const [msg] = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(messages).where(eq(messages.id, result.messageId)));
    expect(msg.role).toBe('bot');
    expect(msg.isPending).toBe(true);
    expect(msg.visibleAt.getTime()).toBeGreaterThan(msg.createdAt.getTime());

    // The decision, the rendition and the message are all linked.
    const [pd] = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(policyDecisions).where(eq(policyDecisions.id, result.policyDecisionId)));
    expect(pd.renderedMessageId).toBe(result.messageId);
    expect(pd.triggerMessageId).toBe(trigger.id);
    expect(pd.extractionId).toBeTruthy();
    expect(pd.chosenDelaySeconds).toBe(result.delaySeconds);

    const rends = await withOrgContext(f.orgId, (tx) => tx.select().from(messageRenditions)
      .where(eq(messageRenditions.policyDecisionId, result.policyDecisionId)));
    expect(rends).toHaveLength(1);
    expect(rends[0].verdict).toBe('passed');

    const [negRow] = await withOrgContext(f.orgId, (tx) => tx.select().from(negotiations)
      .where(eq(negotiations.id, f.negotiationId)));
    expect(negRow.pendingMessageId).toBe(result.messageId);
    expect(negRow.roundNumber).toBe(1);
  });

  test('the pending reply reaches the buyer and NOT the supplier', async () => {
    const f = await fixture('TurnAudience');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');

    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: fakeModel(),
    });

    const buyer = await buyerView(f.orgId, f.negotiationId);
    const supplier = await supplierView(f.orgId, f.negotiationId);

    expect(buyer.some((m) => m.id === result.messageId)).toBe(true);
    expect(supplier.some((m) => m.id === result.messageId)).toBe(false);
  });

  test('emits to the buyer room only while the reply is pending', async () => {
    const f = await fixture('TurnEmit');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');

    const emitted = [];
    const io = fakeIo(emitted);

    await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      io,
      providerConfig: configured,
      llm: fakeModel(),
    });

    const rooms = emitted.filter((e) => e.evt === 'message').map((e) => e.room);
    expect(rooms).toContain(`neg:${f.negotiationId}:buyer`);
    expect(rooms).not.toContain(`neg:${f.negotiationId}:supplier`);
  });
});

describe('two consecutive turns — the pending-message unique index', () => {
  test('a second turn releases the first reply and does not violate the index', async () => {
    const f = await fixture('TurnTwice');

    const t1 = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');
    const r1 = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: t1.id,
      providerConfig: configured,
      llm: fakeModel(),
    });
    expect(r1.status).toBe('sent');

    // Time passes: the first reply's delay elapses.
    await backdate(f.orgId, r1.messageId);

    const t2 = await supplierSays(f.orgId, f.negotiationId, 'Best we can do is 117.00.');
    const r2 = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: t2.id,
      providerConfig: configured,
      llm: fakeModel({ offeredPrice: '117.00' }),
    });

    // Without the release step this throws a 23505 unique violation.
    expect(r2.status).toBe('sent');
    expect(r2.roundNumber).toBe(2);

    const botMessages = await withOrgContext(f.orgId, (tx) => tx.select().from(messages)
      .where(and(eq(messages.negotiationId, f.negotiationId), eq(messages.role, 'bot'))));
    expect(botMessages).toHaveLength(2);
    expect(botMessages.filter((m) => m.isPending)).toHaveLength(1);

    // The first is now visible to the supplier; the second is not yet.
    const supplier = await supplierView(f.orgId, f.negotiationId);
    expect(supplier.some((m) => m.id === r1.messageId)).toBe(true);
    expect(supplier.some((m) => m.id === r2.messageId)).toBe(false);
  });

  test('a turn arriving while a reply is still pending is skipped, not raced', async () => {
    const f = await fixture('TurnPendingSkip');
    const t1 = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');
    await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: t1.id,
      providerConfig: configured,
      llm: fakeModel(),
    });

    const t2 = await supplierSays(f.orgId, f.negotiationId, 'Any update?');
    const r2 = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: t2.id,
      providerConfig: configured,
      llm: fakeModel(),
    });

    expect(r2.status).toBe('skipped');
    expect(r2.reason).toBe('reply_already_pending');
  });

  test('releaseDuePendingMessages makes a due reply supplier-visible and clears the pointer', async () => {
    const f = await fixture('TurnRelease');
    const t = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');
    const r = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: t.id,
      providerConfig: configured,
      llm: fakeModel(),
    });

    expect((await supplierView(f.orgId, f.negotiationId)).some((m) => m.id === r.messageId)).toBe(false);

    await backdate(f.orgId, r.messageId);
    await releaseDuePendingMessages({ orgId: f.orgId, negotiationId: f.negotiationId });

    expect((await supplierView(f.orgId, f.negotiationId)).some((m) => m.id === r.messageId)).toBe(true);
    const [negRow] = await withOrgContext(f.orgId, (tx) => tx.select().from(negotiations)
      .where(eq(negotiations.id, f.negotiationId)));
    expect(negRow.pendingMessageId).toBeNull();
    expect(negRow.pendingReplyAt).toBeNull();
  });
});

describe('failure paths never reach the supplier', () => {
  test('extraction failure sends nothing and flags the buyer', async () => {
    const f = await fixture('TurnExtractFail');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');

    const emitted = [];
    const io = fakeIo(emitted);

    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      io,
      providerConfig: configured,
      llm: async () => { throw new LlmError('LLM_AUTH_FAILED', 'rejected the API key', 'DeepSeek'); },
    });

    expect(result.status).toBe('needs_review');
    expect(JSON.stringify(result)).not.toContain('rejected the API key');

    // The strong assertion: the supplier's own view has no bot message.
    const supplier = await supplierView(f.orgId, f.negotiationId);
    expect(supplier.some((m) => m.role === 'bot')).toBe(false);
    const all = await withOrgContext(f.orgId, (tx) => tx.select().from(messages)
      .where(and(eq(messages.negotiationId, f.negotiationId), eq(messages.role, 'bot'))));
    expect(all).toHaveLength(0);

    // The buyer is told, on the buyer room only.
    const review = emitted.filter((e) => e.evt === 'needs_review');
    expect(review).toHaveLength(1);
    expect(review[0].room).toBe(`neg:${f.negotiationId}:buyer`);

    const audit = await withOrgContext(f.orgId, (tx) => tx.select().from(auditLog)
      .where(eq(auditLog.targetId, f.negotiationId)));
    expect(audit.some((a) => a.action === 'bot_turn.needs_review')).toBe(true);
  });

  test('three rejected renditions send nothing and flag the buyer', async () => {
    const f = await fixture('TurnRenderFail');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');

    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      // Always leaks the target (100.00) — the validator kills every attempt.
      llm: fakeModel({ renditions: ['Our target is 100.00, so meet us there.'] }),
    });

    expect(result.status).toBe('needs_review');
    expect(result.reason).toBe('render_failed');

    const all = await withOrgContext(f.orgId, (tx) => tx.select().from(messages)
      .where(and(eq(messages.negotiationId, f.negotiationId), eq(messages.role, 'bot'))));
    expect(all).toHaveLength(0);

    // Every rejected attempt is kept with its reasons.
    const rends = await withOrgContext(f.orgId, (tx) => tx.select().from(messageRenditions)
      .where(eq(messageRenditions.policyDecisionId, result.policyDecisionId)));
    expect(rends).toHaveLength(3);
    expect(rends.every((r) => r.verdict === 'rejected')).toBe(true);
    expect(rends[0].rejectionReasons.map((x) => x.code)).toContain('TARGET_VALUE_DISCLOSED');
  });

  test('a closed negotiation is skipped entirely', async () => {
    const f = await fixture('TurnClosed');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');
    await request(app).post(`/api/negotiations/${f.negotiationId}/close`)
      .set('Cookie', f.cookie).send({ outcomeReason: 'abandoned' });

    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: fakeModel(),
    });
    expect(result.status).toBe('skipped');
    expect(result.reason).toBe('negotiation_not_open');
  });
});

describe('terminal moves', () => {
  test('accept closes the negotiation with no pending message, satisfying both CHECKs', async () => {
    // A supplier offer at target, past the minimum acceptance round.
    const f = await fixture('TurnAccept');
    await withOrgContext(f.orgId, (tx) => tx.update(negotiations)
      .set({ roundNumber: 6 }).where(eq(negotiations.id, f.negotiationId)));

    const trigger = await supplierSays(f.orgId, f.negotiationId, 'Fine, 100.00 it is.');
    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: fakeModel({ offeredPrice: '100.00', renditions: ['Agreed at 100.00. We will send the order through.'] }),
    });

    expect(result.status).toBe('sent');
    expect(result.move).toBe('accept');
    expect(result.delaySeconds).toBe(0);

    const [negRow] = await withOrgContext(f.orgId, (tx) => tx.select().from(negotiations)
      .where(eq(negotiations.id, f.negotiationId)));
    expect(negRow.status).toBe('closed');
    expect(negRow.outcomeReason).toBe('concluded');
    expect(negRow.pendingMessageId).toBeNull();

    // A terminal message is not withheld from the supplier.
    const supplier = await supplierView(f.orgId, f.negotiationId);
    expect(supplier.some((m) => m.id === result.messageId)).toBe(true);
  });

  test('a mid-negotiation walk_away closes the negotiation as walked_away', async () => {
    // The other terminal branch, which is easy to leave untested because
    // walk_away sanctions no numbers: if the rendition quotes any figure
    // it is rejected three times and the negotiation stays OPEN on a
    // needs_review, which is a materially different outcome from closing.
    const f = await fixture('TurnWalkAway');
    // Round 5 with no movement ever received, so roundsSinceTheyMoved
    // clears the balanced profile's stalemateRounds of 4.
    await withOrgContext(f.orgId, (tx) => tx.update(negotiations)
      .set({ roundNumber: 5 }).where(eq(negotiations.id, f.negotiationId)));

    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We will not move. 200.00 is final.');
    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: fakeModel({
        offeredPrice: '200.00',
        stance: 'firm',
        renditions: ['We are too far apart on this one, so we will close it here.'],
      }),
    });

    expect(result.status).toBe('sent');
    expect(result.move).toBe('walk_away');
    expect(result.delaySeconds).toBe(0);

    const [negRow] = await withOrgContext(f.orgId, (tx) => tx.select().from(negotiations)
      .where(eq(negotiations.id, f.negotiationId)));
    expect(negRow.status).toBe('closed');
    expect(negRow.outcomeReason).toBe('walked_away');
    expect(negRow.pendingMessageId).toBeNull();

    const [pd] = await withOrgContext(f.orgId, (tx) => tx.select().from(policyDecisions)
      .where(eq(policyDecisions.id, result.policyDecisionId)));
    expect(pd.rationaleCode).toBe('HOPELESS_GAP');
    expect(pd.floorCheckPassed).toBe(false);
  });

  test('a walk_away that invents a number is NOT sent, and leaves the negotiation open', async () => {
    // The counterpart to the test above. walk_away sanctions no numbers,
    // so a model that reaches for one it was not given is rejected three
    // times and a human is left to close the negotiation instead —
    // "closed" and "still open pending review" being very different
    // states for a buyer.
    //
    // Note the figure below is 175.00, NOT the supplier's own 200.00.
    // Quoting THEIR number back is allowed even here (the orchestrator
    // passes the supplier's extracted position as quotableValues, and you
    // cannot leak a number the counterparty said first) — an earlier
    // draft of this test used 200.00 and passed validation, correctly.
    const f = await fixture('TurnWalkAwayRejected');
    await withOrgContext(f.orgId, (tx) => tx.update(negotiations)
      .set({ roundNumber: 5 }).where(eq(negotiations.id, f.negotiationId)));

    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We will not move. 200.00 is final.');
    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: fakeModel({
        offeredPrice: '200.00',
        stance: 'firm',
        renditions: ['We could only consider something nearer 175.00, so we will stop here.'],
      }),
    });

    expect(result.status).toBe('needs_review');
    expect(result.reason).toBe('render_failed');

    const [negRow] = await withOrgContext(f.orgId, (tx) => tx.select().from(negotiations)
      .where(eq(negotiations.id, f.negotiationId)));
    expect(negRow.status).not.toBe('closed');
    expect(negRow.outcomeReason).toBeNull();

    const all = await withOrgContext(f.orgId, (tx) => tx.select().from(messages)
      .where(and(eq(messages.negotiationId, f.negotiationId), eq(messages.role, 'bot'))));
    expect(all).toHaveLength(0);
  });
});

describe('tenant isolation', () => {
  test('a turn for another org\'s negotiation finds nothing and does nothing', async () => {
    const a = await fixture('TurnOrgA');
    const b = await fixture('TurnOrgB');
    const trigger = await supplierSays(a.orgId, a.negotiationId, 'We can do 119.00 per kg.');

    const result = await runBotTurn({
      orgId: b.orgId,
      negotiationId: a.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: fakeModel(),
    });

    expect(result.status).toBe('skipped');
    expect(result.reason).toBe('negotiation_not_open');

    const all = await withOrgContext(a.orgId, (tx) => tx.select().from(messages)
      .where(and(eq(messages.negotiationId, a.negotiationId), eq(messages.role, 'bot'))));
    expect(all).toHaveLength(0);
  });
});
