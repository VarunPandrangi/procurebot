// apps/api/test/escalation.test.js
//
// Escalation has to SURVIVE. Before the columns existed, a needs_review
// outcome reached the buyer only as a socket event to a room they were
// probably not in — the supplier replies whenever they reply — and a
// refresh erased it. docs/DESIGN-PRINCIPLES.md calls this "the most
// important state in the product... it must be impossible to miss",
// which no amount of frontend work can deliver on an event nobody got.
//
// So every test here reads the state back from a FRESH query rather than
// asserting on runBotTurn's return value. That is the difference the
// change is about.

import { describe, test, expect, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { createApp } from '../app.js';
import { closeDb, withOrgContext } from '../db/client.js';
import { messages, negotiations } from '../db/schema.js';
import { runBotTurn } from '../services/botTurn.js';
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

async function fixture(label) {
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
  });

  return { cookie, orgId, negotiationId };
}

async function supplierSays(orgId, negotiationId, content) {
  const [row] = await withOrgContext(orgId, (tx) => tx.insert(messages).values({
    orgId, negotiationId, role: 'supplier', content, isPending: false, visibleAt: new Date(),
  }).returning());
  return row;
}

function readNegotiation(orgId, negotiationId) {
  return withOrgContext(orgId, async (tx) => {
    const [row] = await tx.select().from(negotiations)
      .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId)));
    return row;
  });
}

/** Drives a turn whose extraction fails, which escalates. */
function failingModel() {
  return async () => { throw new LlmError('LLM_NO_KEY', 'no key configured', null); };
}

/** Drives a turn that reaches rendering and then fails validation 3x. */
function leakingModel() {
  return async ({ messages: msgs }) => {
    const system = msgs.find((m) => m.role === 'system')?.content ?? '';
    if (system.includes('You extract structured data')) {
      return {
        text: JSON.stringify({ offeredPrice: '119.00', currency: 'INR', stance: 'firm' }),
        promptTokens: 10, completionTokens: 5, latencyMs: 1,
      };
    }
    // 100.00 is the target — the validator kills this every time.
    return { text: 'Our target is 100.00, meet us there.', promptTokens: 10, completionTokens: 5, latencyMs: 1 };
  };
}

describe('escalation survives the request that created it', () => {
  test('an extraction failure leaves status=escalated with a readable reason', async () => {
    const f = await fixture('EscExtract');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');

    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: failingModel(),
    });
    expect(result.status).toBe('needs_review');

    // Fresh read — this is what a page refresh would see.
    const row = await readNegotiation(f.orgId, f.negotiationId);
    expect(row.status).toBe('escalated');
    expect(row.escalationReason).toBe('extraction_failed');
    expect(row.escalatedAt).toBeInstanceOf(Date);
    expect(row.escalationDetail.errorCode).toBe('LLM_NO_KEY');
  });

  test('a render failure records the decided move, so the UI can say what it was trying to do', async () => {
    const f = await fixture('EscRender');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');

    await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: leakingModel(),
    });

    const row = await readNegotiation(f.orgId, f.negotiationId);
    expect(row.status).toBe('escalated');
    expect(row.escalationReason).toBe('render_failed');
    expect(row.escalationDetail.attempts).toBe(3);
    // The buyer's first question is "what was it trying to say?".
    expect(row.escalationDetail.move).toBeTruthy();
    expect(row.escalationDetail.rationale).toBeTruthy();
    expect(row.escalationDetail.policyDecisionId).toBeTruthy();
  });

  test('an escalated negotiation is findable by status, which is what the dashboard filter needs', async () => {
    const f = await fixture('EscFilter');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');
    await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: failingModel(),
    });

    const listed = await request(app).get('/api/negotiations?status=escalated').set('Cookie', f.cookie);
    expect(listed.status).toBe(200);
    expect(listed.body.negotiations.map((n) => n.id)).toContain(f.negotiationId);
  });

  test('escalating never sends anything to the supplier', async () => {
    const f = await fixture('EscSilent');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');
    await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: failingModel(),
    });

    const bot = await withOrgContext(f.orgId, (tx) => tx.select().from(messages)
      .where(and(eq(messages.negotiationId, f.negotiationId), eq(messages.role, 'bot'))));
    expect(bot).toHaveLength(0);
  });

  test('a closed negotiation is never dragged back to escalated', async () => {
    // Moving a closed row to 'escalated' would strand its non-null
    // outcomeReason and violate outcomeReasonOnlyWhenClosed.
    const f = await fixture('EscClosed');
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');
    await request(app).post(`/api/negotiations/${f.negotiationId}/close`)
      .set('Cookie', f.cookie).send({ outcomeReason: 'abandoned' });

    const result = await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: failingModel(),
    });
    expect(result.status).toBe('skipped');

    const row = await readNegotiation(f.orgId, f.negotiationId);
    expect(row.status).toBe('closed');
    expect(row.outcomeReason).toBe('abandoned');
  });
});

describe('clearing escalation', () => {
  async function escalated(label) {
    const f = await fixture(label);
    const trigger = await supplierSays(f.orgId, f.negotiationId, 'We can do 119.00 per kg.');
    await runBotTurn({
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      triggerMessageId: trigger.id,
      providerConfig: configured,
      llm: failingModel(),
    });
    expect((await readNegotiation(f.orgId, f.negotiationId)).status).toBe('escalated');
    return f;
  }

  test('POST /:id/resume returns the negotiation to active and wipes the detail', async () => {
    const f = await escalated('EscResume');

    const res = await request(app).post(`/api/negotiations/${f.negotiationId}/resume`).set('Cookie', f.cookie);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('active');

    const row = await readNegotiation(f.orgId, f.negotiationId);
    expect(row.status).toBe('active');
    expect(row.escalatedAt).toBeNull();
    expect(row.escalationReason).toBeNull();
    expect(row.escalationDetail).toBeNull();
  });

  test('the buyer replying clears it too — intervening IS the resolution', async () => {
    const f = await escalated('EscReply');

    const res = await request(app).post(`/api/negotiations/${f.negotiationId}/messages`)
      .set('Cookie', f.cookie).send({ content: 'Let me take this one directly. What is your best on freight?' });
    expect(res.status).toBe(201);

    const row = await readNegotiation(f.orgId, f.negotiationId);
    expect(row.status).toBe('active');
    expect(row.escalationReason).toBeNull();
  });

  test('resume is idempotent — resuming a non-escalated negotiation is a no-op, not an error', async () => {
    const f = await fixture('EscIdempotent');
    const res = await request(app).post(`/api/negotiations/${f.negotiationId}/resume`).set('Cookie', f.cookie);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('draft');
  });

  test('resume refuses a closed negotiation', async () => {
    const f = await fixture('EscResumeClosed');
    await request(app).post(`/api/negotiations/${f.negotiationId}/close`)
      .set('Cookie', f.cookie).send({ outcomeReason: 'concluded' });

    const res = await request(app).post(`/api/negotiations/${f.negotiationId}/resume`).set('Cookie', f.cookie);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_CLOSED');
  });

  test('another org cannot resume this negotiation — 404, not 403', async () => {
    const f = await escalated('EscOrgA');
    const other = await fixture('EscOrgB');

    const res = await request(app).post(`/api/negotiations/${f.negotiationId}/resume`)
      .set('Cookie', other.cookie);
    expect(res.status).toBe(404);

    // And it is genuinely untouched.
    expect((await readNegotiation(f.orgId, f.negotiationId)).status).toBe('escalated');
  });
});
