// apps/api/test/negotiation-state-route.test.js
//
// GET /api/negotiations/:id/state and the supplier-identity fields.
//
// The isolation test here is not a formality. This endpoint returns
// targets, walk-away floors, remaining concession budget and the bot's
// reasoning — the material docs/NEGOTIATION-ENGINE.md says exists only in
// the database. A cross-org leak here hands another company the exact
// number to negotiate against.

import { describe, test, expect, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createApp } from '../app.js';
import { closeDb, withOrgContext } from '../db/client.js';
import { concessionLedger, policyDecisions, negotiations } from '../db/schema.js';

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

async function fixture(label, { supplierCompanyName } = {}) {
  const signup = await request(app).post('/api/auth/signup').send({
    email: uniqueEmail(label), password: 'correct horse battery staple', companyName: `${label} Co`,
  });
  const cookie = cookieFrom(signup);
  const orgId = signup.body.org.id;
  const supplierEmail = uniqueEmail('supplier');

  const neg = await request(app).post('/api/negotiations').set('Cookie', cookie).send({
    name: `${label} negotiation`,
    itemName: 'Widget',
    supplierEmail,
    ...(supplierCompanyName ? { supplierCompanyName } : {}),
  });
  expect(neg.status).toBe(201);
  const negotiationId = neg.body.id;

  const issue = await request(app).post(`/api/negotiations/${negotiationId}/issues`)
    .set('Cookie', cookie).send({
      issueKey: 'unit_price',
      valueKind: 'money',
      direction: 'lower_is_better',
      currency: 'INR',
      valueScale: 2,
      quotedValue: 12000,
      targetValue: 10000,
      walkAwayValue: 11500,
      weightBp: 10000,
      concessionBudget: 1500,
    });
  expect(issue.status).toBe(201);

  return {
    cookie, orgId, negotiationId, supplierEmail, issueId: issue.body.id,
  };
}

describe('supplier identity on the negotiation payload', () => {
  test('GET /:id carries supplierCompanyName and supplierEmail', async () => {
    const f = await fixture('StateSupplier', { supplierCompanyName: 'Vendor Ltd' });
    const res = await request(app).get(`/api/negotiations/${f.negotiationId}`).set('Cookie', f.cookie);

    expect(res.status).toBe(200);
    expect(res.body.supplierCompanyName).toBe('Vendor Ltd');
    expect(res.body.supplierEmail).toBe(f.supplierEmail);
  });

  test('the list carries them too — a dashboard cannot render a uuid', async () => {
    const f = await fixture('StateList', { supplierCompanyName: 'Listed Vendor' });
    const res = await request(app).get('/api/negotiations').set('Cookie', f.cookie);

    const row = res.body.negotiations.find((n) => n.id === f.negotiationId);
    expect(row.supplierCompanyName).toBe('Listed Vendor');
    expect(row.supplierEmail).toBe(f.supplierEmail);
  });

  test('company name falls back to the email domain when not supplied', async () => {
    const f = await fixture('StateFallback');
    const res = await request(app).get(`/api/negotiations/${f.negotiationId}`).set('Cookie', f.cookie);
    expect(res.body.supplierCompanyName).toBe(f.supplierEmail.split('@')[1]);
  });
});

describe('GET /api/negotiations/:id/state', () => {
  test('returns issues with positions folded in, ready to render a row', async () => {
    const f = await fixture('StateIssues');
    const res = await request(app).get(`/api/negotiations/${f.negotiationId}/state`).set('Cookie', f.cookie);

    expect(res.status).toBe(200);
    expect(res.body.issues).toHaveLength(1);

    const issue = res.body.issues[0];
    expect(issue.issueKey).toBe('unit_price');
    expect(issue.targetValue).toBe(10000);
    expect(issue.walkAwayValue).toBe(11500);
    expect(issue.quotedValue).toBe(12000);
    expect(issue.valueScale).toBe(2);
    expect(issue.currency).toBe('INR');
    // Position folded on, so the client joins nothing.
    expect(issue).toHaveProperty('ourValue');
    expect(issue).toHaveProperty('theirValue');
    expect(issue.remainingBudget).toBe(1500);
  });

  test('includes the negotiation with supplier identity and escalation fields', async () => {
    const f = await fixture('StateNeg');
    const res = await request(app).get(`/api/negotiations/${f.negotiationId}/state`).set('Cookie', f.cookie);

    expect(res.body.negotiation.id).toBe(f.negotiationId);
    expect(res.body.negotiation.supplierEmail).toBe(f.supplierEmail);
    expect(res.body.negotiation).toHaveProperty('escalationReason');
    expect(res.body.negotiation).toHaveProperty('pendingReplyAt');
  });

  test('an empty ledger and no decisions is a valid state, not an error', async () => {
    const f = await fixture('StateEmpty');
    const res = await request(app).get(`/api/negotiations/${f.negotiationId}/state`).set('Cookie', f.cookie);

    expect(res.status).toBe(200);
    expect(res.body.ledger).toEqual([]);
    expect(res.body.latestDecision).toBeNull();
  });

  test('ledger entries carry the issue KEY and bp-of-budget, not raw ids', async () => {
    const f = await fixture('StateLedger');

    await withOrgContext(f.orgId, async (tx) => {
      const [decision] = await tx.insert(policyDecisions).values({
        orgId: f.orgId,
        negotiationId: f.negotiationId,
        roundNumber: 2,
        policyVersion: 'policy-v1',
        utilityFnVersion: 'utility-v1',
        move: 'trade',
        stateSnapshot: {},
        rationaleCode: 'SCHEDULED_TRADE',
        rationale: 'Boulware schedule allows 1200 bp of the unit_price budget.',
        acceptanceThresholdBp: 7000,
        supplierPackageUtilityBp: 4200,
      }).returning();

      await tx.insert(concessionLedger).values({
        orgId: f.orgId,
        negotiationId: f.negotiationId,
        roundNumber: 2,
        issueId: f.issueId,
        policyDecisionId: decision.id,
        direction: 'given',
        fromValue: 9800,
        toValue: 9980,
        magnitude: 180,
        magnitudeBpOfBudget: 1200,
        pairedAsk: { issueKey: 'payment_days' },
      });
    });

    const res = await request(app).get(`/api/negotiations/${f.negotiationId}/state`).set('Cookie', f.cookie);

    expect(res.body.ledger).toHaveLength(1);
    const entry = res.body.ledger[0];
    // issueId is meaningless in a UI; the key is what makes it legible.
    expect(entry.issueKey).toBe('unit_price');
    expect(entry).not.toHaveProperty('issueId');
    expect(entry.magnitudeBpOfBudget).toBe(1200);
    expect(entry.direction).toBe('given');
    expect(entry.pairedAsk.issueKey).toBe('payment_days');
    expect(entry.valueScale).toBe(2);

    // And the decision, with the rationale policy code wrote.
    expect(res.body.latestDecision.move).toBe('trade');
    expect(res.body.latestDecision.rationaleCode).toBe('SCHEDULED_TRADE');
    expect(res.body.latestDecision.rationale).toMatch(/Boulware/);
    expect(res.body.latestDecision.acceptanceThresholdBp).toBe(7000);
  });

  test('a ledger entry against a RETIRED issue version still resolves its key', async () => {
    // Revising an issue creates a new version with a new id. A ledger row
    // written before the revision points at the old one, and dropping
    // those would silently shorten the history the buyer is shown.
    const f = await fixture('StateRetired');

    await withOrgContext(f.orgId, async (tx) => {
      const [decision] = await tx.insert(policyDecisions).values({
        orgId: f.orgId,
        negotiationId: f.negotiationId,
        roundNumber: 1,
        policyVersion: 'policy-v1',
        utilityFnVersion: 'utility-v1',
        move: 'concede',
        stateSnapshot: {},
        rationaleCode: 'SCHEDULED_CONCESSION',
        rationale: 'fixture',
      }).returning();
      await tx.insert(concessionLedger).values({
        orgId: f.orgId,
        negotiationId: f.negotiationId,
        roundNumber: 1,
        issueId: f.issueId, // the version that is about to be retired
        policyDecisionId: decision.id,
        direction: 'given',
        fromValue: 9800,
        toValue: 9900,
        magnitude: 100,
        magnitudeBpOfBudget: 666,
      });
    });

    const patched = await request(app)
      .patch(`/api/negotiations/${f.negotiationId}/issues/${f.issueId}`)
      .set('Cookie', f.cookie).send({ weightBp: 8000 });
    expect(patched.status).toBe(200);
    expect(patched.body.id).not.toBe(f.issueId);

    const res = await request(app).get(`/api/negotiations/${f.negotiationId}/state`).set('Cookie', f.cookie);
    expect(res.body.ledger).toHaveLength(1);
    expect(res.body.ledger[0].issueKey).toBe('unit_price');
    // And only the current version appears in issues.
    expect(res.body.issues).toHaveLength(1);
    expect(res.body.issues[0].weightBp).toBe(8000);
  });
});

describe('tenant isolation on /state — this endpoint returns the walk-away floor', () => {
  test('org B gets 404 for org A\'s state, and no part of it leaks', async () => {
    const a = await fixture('StateOrgA');
    const b = await fixture('StateOrgB');

    const res = await request(app).get(`/api/negotiations/${a.negotiationId}/state`).set('Cookie', b.cookie);

    expect(res.status).toBe(404);
    // The strong form: nothing from org A's configuration is in the body
    // at any depth, not merely "issues is absent".
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('11500');
    expect(body).not.toContain('unit_price');
    expect(body).not.toContain(a.supplierEmail);
  });

  test('control: org A gets its own state, so the 404 above means isolation not breakage', async () => {
    const a = await fixture('StateControl');
    const res = await request(app).get(`/api/negotiations/${a.negotiationId}/state`).set('Cookie', a.cookie);
    expect(res.status).toBe(200);
    expect(res.body.issues[0].walkAwayValue).toBe(11500);
  });

  test('with no session at all it is 401, not a leak', async () => {
    const a = await fixture('StateAnon');
    const res = await request(app).get(`/api/negotiations/${a.negotiationId}/state`);
    expect(res.status).toBe(401);
  });

  test('a soft-deleted negotiation 404s on /state like everywhere else', async () => {
    const f = await fixture('StateDeleted');
    await request(app).delete(`/api/negotiations/${f.negotiationId}`).set('Cookie', f.cookie);

    const res = await request(app).get(`/api/negotiations/${f.negotiationId}/state`).set('Cookie', f.cookie);
    expect(res.status).toBe(404);

    // Still there, just soft-deleted.
    const [row] = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(negotiations).where(eq(negotiations.id, f.negotiationId)));
    expect(row.deletedAt).toBeInstanceOf(Date);
  });
});
