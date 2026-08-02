// apps/api/test/extraction.test.js
//
// Stage [1], against the real dev Postgres with a fake LLM passed in.
// There is no API key in apps/api/.env, so the provider is injected
// rather than mocked globally — which also means these tests exercise the
// real persistence path (extractions rows, usage_events rows, retry
// bookkeeping) instead of stubbing it out.
//
// The headline test is "extraction failure never produces a chat
// message", asserted in its strong form: after a forced failure, the
// count of messages in the negotiation is unchanged. Asserting that the
// error string is absent from some content field would pass even if a
// different error string were being sent.

import { describe, test, expect, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { createApp } from '../app.js';
import { closeDb, withOrgContext } from '../db/client.js';

// Stages 1 and 4 take a runInOrg thunk rather than an open transaction,
// so the model call happens with no pooled connection checked out —
// see the header of services/extraction/index.js.
const inOrg = (orgId) => (fn) => withOrgContext(orgId, fn);
import { extractions, messages, usageEvents } from '../db/schema.js';
import {
  extractMessage,
  parsePriceToScaled,
  EXTRACTION_PROMPT_VERSION,
} from '../services/extraction/index.js';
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

  const msg = await request(app).post(`/api/negotiations/${negotiationId}/messages`)
    .set('Cookie', cookie).send({ content: 'We can do 108.75 per kg, net 30, but not below that.' });

  return { cookie, orgId, negotiationId, messageId: msg.body.id };
}

function fakeLlm(text) {
  return async () => ({
    text, promptTokens: 120, completionTokens: 40, provider: 'deepseek', model: 'deepseek-chat', latencyMs: 42,
  });
}

describe('parsePriceToScaled', () => {
  test('parses plain, grouped, decimal and symbol-prefixed prices', () => {
    expect(parsePriceToScaled('108.75', 2)).toBe(10875);
    expect(parsePriceToScaled('₹108.75/kg', 2)).toBe(10875);
    expect(parsePriceToScaled('21,000', 2)).toBe(2100000);
    expect(parsePriceToScaled('1,08,750.50', 2)).toBe(10875050);
    expect(parsePriceToScaled('45', 0)).toBe(45);
  });

  test('returns null rather than guessing when there is no number', () => {
    expect(parsePriceToScaled('let me check with my team', 2)).toBeNull();
    expect(parsePriceToScaled(null, 2)).toBeNull();
    expect(parsePriceToScaled('', 2)).toBeNull();
  });
});

describe('successful extraction', () => {
  test('persists payload, promoted columns, rawResponse and promptVersion', async () => {
    const f = await fixture('ExtractOk');
    const result = await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: fakeLlm(JSON.stringify({
        offeredPrice: '108.75', currency: 'INR', paymentTerms: 'Net 30',
        claims: ['raw material cost has risen'], askedQuestion: false, stance: 'firm',
      })),
    });

    expect(result.ok).toBe(true);
    expect(result.payload.stance).toBe('firm');

    const [row] = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(extractions).where(eq(extractions.id, result.extractionId)));

    expect(row.status).toBe('succeeded');
    expect(row.promptVersion).toBe(EXTRACTION_PROMPT_VERSION);
    expect(row.rawResponse).toContain('108.75');
    expect(row.offeredPriceValue).toBe(10875);
    expect(row.offeredPriceCurrency).toBe('INR');
    expect(row.stance).toBe('firm');
    expect(row.payload.claims).toEqual(['raw material cost has risen']);
  });

  test('writes a usage_events row — a call that skips it is a revenue bug', async () => {
    const f = await fixture('ExtractUsage');
    await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: fakeLlm(JSON.stringify({ offeredPrice: '100', stance: 'flexible' })),
    });

    const rows = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(usageEvents).where(eq(usageEvents.negotiationId, f.negotiationId)));

    expect(rows).toHaveLength(1);
    expect(rows[0].purpose).toBe('extraction');
    expect(rows[0].status).toBe('succeeded');
    expect(rows[0].promptTokens).toBe(120);
    expect(rows[0].keySource).toBe('platform');
  });

  test('tolerates a model that wraps its JSON in a code fence', async () => {
    const f = await fixture('ExtractFence');
    const result = await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: fakeLlm('```json\n{"offeredPrice":"99.50","stance":"flexible"}\n```'),
    });
    expect(result.ok).toBe(true);
    expect(result.payload.offeredPrice).toBe('99.50');
  });

  test('a message mentioning nothing extractable still succeeds, with nulls', async () => {
    const f = await fixture('ExtractEmpty');
    const result = await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: fakeLlm(JSON.stringify({ askedQuestion: true, stance: 'unknown' })),
    });
    expect(result.ok).toBe(true);
    expect(result.payload.offeredPrice).toBeUndefined();
  });
});

describe('extraction failure never becomes a chat message', () => {
  test('a failing provider produces no message row at all', async () => {
    const f = await fixture('ExtractFail');

    const before = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(messages).where(and(
        eq(messages.orgId, f.orgId), eq(messages.negotiationId, f.negotiationId))));

    const result = await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: async () => {
        throw new LlmError(
          'LLM_AUTH_FAILED',
          'The model provider rejected the API key.',
          'Authentication failed for DeepSeek',
        );
      },
    });

    expect(result.ok).toBe(false);

    const after = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(messages).where(and(
        eq(messages.orgId, f.orgId), eq(messages.negotiationId, f.negotiationId))));

    // The strong form: not "the error text isn't in the message", but
    // "no message was created". docs/AUDIT.md N9 is that 21% of
    // production bot turns were an error string; this asserts the shape
    // that made it possible is gone.
    expect(after).toHaveLength(before.length);
    expect(after.some((m) => m.role === 'bot')).toBe(false);
  });

  test('the failure result carries no text field for a caller to send', async () => {
    const f = await fixture('ExtractNoText');
    const result = await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: async () => { throw new LlmError('LLM_TIMEOUT', 'timed out', '60000ms'); },
    });

    expect(result.ok).toBe(false);
    expect(Object.keys(result).sort()).toEqual(['errorCode', 'extractionId', 'ok']);
    // Nothing on the result is derived from the exception's message, so
    // there is no value here that could be mistaken for prose to send.
    expect(JSON.stringify(result)).not.toContain('timed out');
  });

  test('retries exactly once, then records a failed row', async () => {
    const f = await fixture('ExtractRetry');
    let calls = 0;
    const result = await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: async () => { calls += 1; throw new LlmError('LLM_TIMEOUT', 'timed out', null); },
    });

    expect(calls).toBe(2);
    expect(result.ok).toBe(false);

    const rows = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(extractions).where(eq(extractions.negotiationId, f.negotiationId)));

    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.attempt === 1).status).toBe('pending');
    expect(rows.find((r) => r.attempt === 2).status).toBe('failed');
  });

  test('a retry that succeeds returns ok and leaves one pending row behind', async () => {
    const f = await fixture('ExtractRetryOk');
    let calls = 0;
    const result = await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: async () => {
        calls += 1;
        if (calls === 1) throw new LlmError('LLM_RATE_LIMITED', 'slow down', null);
        return { text: JSON.stringify({ offeredPrice: '95', stance: 'flexible' }), promptTokens: 10, completionTokens: 5, latencyMs: 12 };
      },
    });

    expect(result.ok).toBe(true);
    const rows = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(extractions).where(eq(extractions.negotiationId, f.negotiationId)));
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.attempt === 2).status).toBe('succeeded');
  });

  test('unparseable model output is a failure, not a garbage payload', async () => {
    const f = await fixture('ExtractGarbage');
    const result = await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: fakeLlm('Sure! Here is my analysis of their offer: they seem flexible.'),
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('EXTRACTION_UNPARSEABLE');
  });

  test('with no API key configured, extraction fails closed and writes no message', async () => {
    const f = await fixture('ExtractNoKey');
    const result = await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: { provider: 'deepseek', apiKey: null, model: null, keySource: 'platform', configured: false },
      llm: fakeLlm('{}'),
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('LLM_NO_KEY');

    const msgs = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(messages).where(eq(messages.negotiationId, f.negotiationId)));
    expect(msgs.some((m) => m.role === 'bot')).toBe(false);
  });

  test('a failed extraction writes a usage_events row too — failures cost money', async () => {
    const f = await fixture('ExtractFailUsage');
    await extractMessage({
      runInOrg: inOrg(f.orgId),
      orgId: f.orgId,
      negotiationId: f.negotiationId,
      sourceMessageId: f.messageId,
      providerConfig: configured,
      llm: fakeLlm('not json'),
    });

    const rows = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(usageEvents).where(eq(usageEvents.negotiationId, f.negotiationId)));

    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.status === 'failed')).toBe(true);
    expect(rows[0].errorCode).toBe('EXTRACTION_UNPARSEABLE');
  });
});

describe('tenant isolation', () => {
  test('extracting another org\'s message is a 404, not a cross-org read', async () => {
    const a = await fixture('ExtractOrgA');
    const b = await fixture('ExtractOrgB');

    await expect(extractMessage({
      runInOrg: inOrg(b.orgId),
      orgId: b.orgId,
      negotiationId: b.negotiationId,
      sourceMessageId: a.messageId,
      providerConfig: configured,
      llm: fakeLlm('{}'),
    })).rejects.toThrow(/not found/i);
  });
});
