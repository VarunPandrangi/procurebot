// apps/api/test/negotiation-state.test.js
//
// Stage [2]. The pure helpers are unit-tested directly; buildState is
// tested against the real dev Postgres through the same routes a buyer
// uses, because a snapshot built from hand-inserted rows would not prove
// the shape the engine actually receives.
//
// The load-bearing assertion here is the JSON round-trip:
// db/schema.js requires policy_decisions.stateSnapshot to be "complete
// enough to re-run the policy deterministically", and a snapshot that
// changes when it passes through JSON is one that replays differently
// than it decided. That single test is what makes the replay harness
// trustworthy.

import { describe, test, expect, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { closeDb, withOrgContext } from '../db/client.js';
import { policyDecisions, concessionLedger, negotiationIssues } from '../db/schema.js';
import { and, eq } from 'drizzle-orm';
import {
  buildState,
  summariseLedger,
  derivePositions,
  isWithinFloor,
  isBetterThan,
} from '../services/negotiation-state/index.js';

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

async function newNegotiationWithIssue(label) {
  const signup = await request(app).post('/api/auth/signup').send({
    email: uniqueEmail(label), password: 'correct horse battery staple', companyName: `${label} Co`,
  });
  expect(signup.status).toBe(201);
  const cookie = cookieFrom(signup);
  const orgId = signup.body.org.id;

  const neg = await request(app).post('/api/negotiations').set('Cookie', cookie).send({
    name: `${label} negotiation`, itemName: 'Widget', supplierEmail: uniqueEmail('supplier'),
  });
  expect(neg.status).toBe(201);

  const issue = await request(app).post(`/api/negotiations/${neg.body.id}/issues`)
    .set('Cookie', cookie).send({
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
  expect(issue.status).toBe(201);

  return { cookie, orgId, negotiationId: neg.body.id, issueId: issue.body.id };
}

describe('isWithinFloor — the comparison the walk-away rule rests on', () => {
  test('lower_is_better: at or below the floor passes, above it fails', () => {
    expect(isWithinFloor(11000, 12000, 'lower_is_better')).toBe(true);
    expect(isWithinFloor(12000, 12000, 'lower_is_better')).toBe(true);
    expect(isWithinFloor(12001, 12000, 'lower_is_better')).toBe(false);
  });

  test('higher_is_better: at or above the floor passes', () => {
    expect(isWithinFloor(90, 80, 'higher_is_better')).toBe(true);
    expect(isWithinFloor(80, 80, 'higher_is_better')).toBe(true);
    expect(isWithinFloor(79, 80, 'higher_is_better')).toBe(false);
  });

  test('a null value (no offer yet) is not a breach', () => {
    expect(isWithinFloor(null, 12000, 'lower_is_better')).toBe(true);
  });

  test('isBetterThan respects direction', () => {
    expect(isBetterThan(100, 200, 'lower_is_better')).toBe(true);
    expect(isBetterThan(200, 100, 'higher_is_better')).toBe(true);
  });
});

describe('summariseLedger', () => {
  const row = (direction, roundNumber, magnitudeBpOfBudget, issueId = 'i1') => ({
    issueId, direction, roundNumber, magnitude: 100, magnitudeBpOfBudget,
  });

  test('counts consecutive given entries at the tail, stopping at the last received', () => {
    const s = summariseLedger([
      row('given', 1, 500),
      row('received', 2, 400),
      row('given', 3, 300),
      row('given', 4, 200),
    ]);
    expect(s.consecutiveGivenWithoutReceipt).toBe(2);
    expect(s.givenCount).toBe(3);
    expect(s.receivedCount).toBe(1);
  });

  test('a received entry at the tail resets the reciprocity counter to zero', () => {
    const s = summariseLedger([row('given', 1, 500), row('received', 2, 400)]);
    expect(s.consecutiveGivenWithoutReceipt).toBe(0);
  });

  test('lastGivenBpOfBudget is the most recent given entry — what diminishing increments compare against', () => {
    const s = summariseLedger([row('given', 1, 500), row('received', 2, 0), row('given', 3, 300)]);
    expect(s.lastGivenBpOfBudget).toBe(300);
    expect(s.lastGivenRound).toBe(3);
  });

  test('an empty ledger has no last concession and no reciprocity debt', () => {
    const s = summariseLedger([]);
    expect(s.lastGivenBpOfBudget).toBeNull();
    expect(s.consecutiveGivenWithoutReceipt).toBe(0);
  });
});

describe('derivePositions', () => {
  const issue = {
    id: 'i1', issueKey: 'unit_price', direction: 'lower_is_better',
    concessionBudget: 2000, concessionUsed: 500,
  };

  test('our position comes from the ledger, never from message text', () => {
    const p = derivePositions([issue], [
      { issueId: 'i1', direction: 'given', toValue: 10500 },
      { issueId: 'i1', direction: 'given', toValue: 10800 },
    ], null);
    expect(p.unit_price.ourValue).toBe(10800);
    expect(p.unit_price.remainingBudget).toBe(1500);
  });

  test('their position falls back to the extraction\'s promoted price column', () => {
    const p = derivePositions([issue], [], { offeredPriceValue: 11500 });
    expect(p.unit_price.theirValue).toBe(11500);
  });

  test('a received ledger entry outranks the extraction column', () => {
    const p = derivePositions([issue], [
      { issueId: 'i1', direction: 'received', toValue: 11200 },
    ], { offeredPriceValue: 99999 });
    expect(p.unit_price.theirValue).toBe(11200);
  });
});

describe('buildState against the real database', () => {
  test('the snapshot survives a JSON round-trip unchanged — the property replay depends on', async () => {
    const f = await newNegotiationWithIssue('StateJson');
    const state = await withOrgContext(f.orgId, (tx) =>
      buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId }));

    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });

  test('reports the current issue with its floor, budget and weight', async () => {
    const f = await newNegotiationWithIssue('StateIssues');
    const state = await withOrgContext(f.orgId, (tx) =>
      buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId }));

    expect(state.stateVersion).toBe('state-v1');
    expect(state.issues).toHaveLength(1);
    expect(state.issues[0]).toMatchObject({
      issueKey: 'unit_price',
      direction: 'lower_is_better',
      targetValue: 10000,
      walkAwayValue: 12000,
      concessionBudget: 2000,
      concessionUsed: 0,
    });
    expect(state.positions.unit_price.remainingBudget).toBe(2000);
  });

  test('only the current version of an issue appears after the issue is revised', async () => {
    const f = await newNegotiationWithIssue('StateVersioned');
    const patch = await request(app)
      .patch(`/api/negotiations/${f.negotiationId}/issues/${f.issueId}`)
      .set('Cookie', f.cookie)
      .send({ weightBp: 7000 });
    expect(patch.status).toBe(200);

    const state = await withOrgContext(f.orgId, (tx) =>
      buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId }));

    expect(state.issues).toHaveLength(1);
    expect(state.issues[0].weightBp).toBe(7000);
    expect(state.issues[0].version).toBe(2);

    // The retired row still exists — the snapshot filters it, it is not deleted.
    const allVersions = await withOrgContext(f.orgId, (tx) =>
      tx.select().from(negotiationIssues).where(and(
        eq(negotiationIssues.orgId, f.orgId),
        eq(negotiationIssues.negotiationId, f.negotiationId),
      )));
    expect(allVersions.length).toBe(2);
  });

  test('ledger entries drive our position and the reciprocity counter', async () => {
    const f = await newNegotiationWithIssue('StateLedger');

    await withOrgContext(f.orgId, async (tx) => {
      const [decision] = await tx.insert(policyDecisions).values({
        orgId: f.orgId,
        negotiationId: f.negotiationId,
        roundNumber: 1,
        policyVersion: 'test',
        utilityFnVersion: 'test',
        move: 'concede',
        stateSnapshot: {},
        rationaleCode: 'TEST',
        rationale: 'fixture',
      }).returning();

      await tx.insert(concessionLedger).values([
        {
          orgId: f.orgId,
          negotiationId: f.negotiationId,
          roundNumber: 1,
          issueId: f.issueId,
          policyDecisionId: decision.id,
          direction: 'given',
          fromValue: 8500,
          toValue: 9000,
          magnitude: 500,
          magnitudeBpOfBudget: 2500,
        },
        {
          orgId: f.orgId,
          negotiationId: f.negotiationId,
          roundNumber: 2,
          issueId: f.issueId,
          policyDecisionId: decision.id,
          direction: 'given',
          fromValue: 9000,
          toValue: 9300,
          magnitude: 300,
          magnitudeBpOfBudget: 1500,
        },
      ]);
    });

    const state = await withOrgContext(f.orgId, (tx) =>
      buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId }));

    expect(state.positions.unit_price.ourValue).toBe(9300);
    expect(state.ledger.consecutiveGivenWithoutReceipt).toBe(2);
    expect(state.ledger.lastGivenBpOfBudget).toBe(1500);
    expect(state.ledgerEntries).toHaveLength(2);
  });

  test('elapsedFraction is clamped to [0,1] even past the deadline', async () => {
    const f = await newNegotiationWithIssue('StateClamp');
    const farFuture = new Date(Date.now() + 400 * 24 * 60 * 60 * 1000);
    const state = await withOrgContext(f.orgId, (tx) =>
      buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId, now: farFuture }));

    expect(state.time.elapsedFraction).toBe(1);
    expect(state.time.remainingMs).toBeLessThan(0);
  });

  test('the supplier\'s message text is absent from the snapshot — only its length', async () => {
    const f = await newNegotiationWithIssue('StateNoText');
    const state = await withOrgContext(f.orgId, (tx) =>
      buildState(tx, { orgId: f.orgId, negotiationId: f.negotiationId }));

    // Serialising the whole snapshot and searching it is the strong form:
    // it catches supplier prose smuggled in anywhere, at any depth, not
    // just in the field this test happens to name.
    const serialised = JSON.stringify(state);
    expect(serialised).not.toContain('Matrix test message');
    expect(state.counterparty).toHaveProperty('lastMessageLength');
    expect(state.counterparty).not.toHaveProperty('lastMessageText');
  });

  test('another org cannot build state for this negotiation', async () => {
    const f = await newNegotiationWithIssue('StateOrgA');
    const other = await newNegotiationWithIssue('StateOrgB');

    await expect(
      withOrgContext(other.orgId, (tx) =>
        buildState(tx, { orgId: other.orgId, negotiationId: f.negotiationId })),
    ).rejects.toThrow(/not found/i);
  });
});
