// apps/api/test/policy-persistence.test.js
//
// The one test that actually checks the claim db/schema.js makes about
// policy_decisions.stateSnapshot: that it is "complete enough to re-run
// the policy deterministically against it".
//
// test/policy-engine.test.js round-trips a snapshot through
// JSON.parse(JSON.stringify(...)) in memory, which is a weaker check —
// it never touches Postgres, so it cannot catch a value that jsonb
// stores differently than JavaScript holds it (a -0 becoming 0, a large
// integer losing precision, a Date that was never serialised). This runs
// decide() against the value READ BACK OUT of the database and requires
// an identical decision.

import { describe, test, expect, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createApp } from '../app.js';
import { closeDb, withOrgContext } from '../db/client.js';
import { policyDecisions } from '../db/schema.js';
import { buildState } from '../services/negotiation-state/index.js';
import { decide } from '../services/policy/index.js';
import { persistDecision } from '../services/policy/persist.js';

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

async function fixture(label) {
  const signup = await request(app).post('/api/auth/signup').send({
    email: uniqueEmail(label), password: 'correct horse battery staple', companyName: `${label} Co`,
  });
  const cookie = cookieFrom(signup);
  const orgId = signup.body.org.id;

  const neg = await request(app).post('/api/negotiations').set('Cookie', cookie).send({
    name: `${label} negotiation`, itemName: 'Widget', supplierEmail: uniqueEmail('supplier'),
  });

  await request(app).post(`/api/negotiations/${neg.body.id}/issues`).set('Cookie', cookie).send({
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

  return { cookie, orgId, negotiationId: neg.body.id };
}

describe('persisting a decision', () => {
  test('a decision re-run from the snapshot READ BACK OUT OF POSTGRES is identical', async () => {
    const f = await fixture('PersistDeterminism');

    const { decisionId, original } = await withOrgContext(f.orgId, async (tx) => {
      const state = await buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId });
      const d = decide(state);
      const id = await persistDecision(tx, {
        orgId: f.orgId,
        negotiationId: f.negotiationId,
        roundNumber: state.negotiation.roundNumber,
        decision: d,
        state,
      });
      return { decisionId: id, original: d };
    });

    const [row] = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(policyDecisions).where(eq(policyDecisions.id, decisionId)));

    // The snapshot as the database gives it back, not as we held it.
    const rerun = decide(row.stateSnapshot);

    expect(rerun.move).toBe(original.move);
    expect(rerun.rationaleCode).toBe(original.rationaleCode);
    expect(rerun.rationale).toBe(original.rationale);
    expect(rerun.sanctionedValues).toEqual(original.sanctionedValues);
    expect(rerun.acceptanceThresholdBp).toBe(original.acceptanceThresholdBp);
    expect(rerun.ourPackageUtilityBp).toBe(original.ourPackageUtilityBp);
  });

  test('stores the decision columns the schema exists to hold', async () => {
    const f = await fixture('PersistColumns');

    const decisionId = await withOrgContext(f.orgId, async (tx) => {
      const state = await buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId });
      const d = decide(state);
      return persistDecision(tx, {
        orgId: f.orgId,
        negotiationId: f.negotiationId,
        roundNumber: 0,
        decision: d,
        state,
        chosenDelaySeconds: 95,
      });
    });

    const [row] = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(policyDecisions).where(eq(policyDecisions.id, decisionId)));

    expect(row.move).toBe('anchor');
    expect(row.policyVersion).toBe('policy-v1');
    expect(row.utilityFnVersion).toBe('utility-v1');
    expect(row.rationaleCode).toBe('OPENING_ANCHOR');
    expect(row.rationale).toMatch(/anchor/i);
    expect(row.floorCheckPassed).toBe(true);
    expect(row.chosenDelaySeconds).toBe(95);
    expect(row.sanctionedValues.unit_price.value).toBeLessThan(10000);
    expect(row.stateSnapshot.stateVersion).toBe('state-v1');
  });

  test('the rationale stored is the one policy code wrote, and names a mechanism', async () => {
    const f = await fixture('PersistRationale');

    const decisionId = await withOrgContext(f.orgId, async (tx) => {
      const state = await buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId });
      return persistDecision(tx, {
        orgId: f.orgId,
        negotiationId: f.negotiationId,
        roundNumber: 0,
        decision: decide(state),
        state,
      });
    });

    const [row] = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(policyDecisions).where(eq(policyDecisions.id, decisionId)));

    // A stable machine-readable code plus prose generated from state.
    // Nothing here came from a model — there is no LLM call anywhere in
    // services/policy/.
    expect(row.rationaleCode).toMatch(/^[A-Z_]+$/);
    expect(row.rationale.length).toBeGreaterThan(20);
  });

  test('a review outcome persists as needs_human_review, not as a move', async () => {
    const f = await fixture('PersistReview');

    // A negotiation with no issues configured cannot be decided.
    const decisionId = await withOrgContext(f.orgId, async (tx) => {
      const state = await buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId });
      const stripped = { ...state, issues: [], positions: {} };
      const d = decide(stripped);
      expect(d.kind).toBe('review');
      return persistDecision(tx, {
        orgId: f.orgId,
        negotiationId: f.negotiationId,
        roundNumber: 0,
        decision: d,
        state: stripped,
      });
    });

    const [row] = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(policyDecisions).where(eq(policyDecisions.id, decisionId)));

    expect(row.move).toBe('needs_human_review');
    expect(row.rationaleCode).toBe('NO_ISSUES_CONFIGURED');
    // The audit trail survives even though nothing will be rendered.
    expect(row.stateSnapshot).toBeTruthy();
  });

  test('decisions are org-scoped — another org cannot read them', async () => {
    const a = await fixture('PersistOrgA');
    const b = await fixture('PersistOrgB');

    const decisionId = await withOrgContext(a.orgId, async (tx) => {
      const state = await buildState(tx, { orgId: a.orgId, negotiationId: a.negotiationId });
      return persistDecision(tx, {
        orgId: a.orgId, negotiationId: a.negotiationId, roundNumber: 0, decision: decide(state), state,
      });
    });

    const visible = await withOrgContext(b.orgId, (tx) =>
      tx.select().from(policyDecisions).where(eq(policyDecisions.id, decisionId)));
    expect(visible).toHaveLength(0);
  });
});
