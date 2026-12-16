// apps/api/test/routes-tenant-isolation.test.js
//
// .claude/rules/tenant-isolation.md: "When you add a route that reads or
// writes tenant data, add a test proving a user in org A gets 404 for
// org B's record. That test is not optional." This is that test, for
// every verb on every resource landing in this commit.
//
// Table-driven over {negotiation, issue, message} x {GET, PUT, PATCH,
// DELETE}. Each cell gets its OWN freshly-created resource — reusing one
// fixture across the whole matrix was tried and rejected: the DELETE
// cell soft-deletes its negotiation, and getNegotiationForOrg filters
// deletedAt, so every cell running after DELETE would 404 correctly for
// the WRONG reason (already deleted, not cross-org), silently
// invalidating the rest of the matrix. Fresh fixtures per cell remove
// verb ordering as a variable entirely.
//
// The control loop is the reason this test can be trusted: it runs the
// IDENTICAL {resource} x {verb} product against org A's OWN fresh
// fixtures and asserts a non-404. Express answers an unmatched route
// with 404 same as "not found in this org" — a resource with no real
// PUT route, or a handler that 404s unconditionally, would make the
// cross-org loop pass while testing nothing. The control catches that.

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { closeDb } from '../db/client.js';
import { randomUUID } from 'node:crypto';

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

async function newOrgSession(label) {
  const email = uniqueEmail(label);
  const res = await request(app).post('/api/auth/signup').send({
    email, password: 'correct horse battery staple', companyName: `${label} Co`,
  });
  expect(res.status).toBe(201);
  return { cookie: cookieFrom(res), orgId: res.body.org.id };
}

async function createNegotiation(cookie) {
  const res = await request(app).post('/api/negotiations').set('Cookie', cookie).send({
    name: 'Matrix negotiation',
    itemName: 'Widget',
    supplierEmail: uniqueEmail('supplier'),
  });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function createIssue(cookie, negotiationId) {
  const res = await request(app).post(`/api/negotiations/${negotiationId}/issues`).set('Cookie', cookie).send({
    issueKey: 'unit_price',
    valueKind: 'money',
    direction: 'lower_is_better',
    currency: 'INR',
    valueScale: 2,
    targetValue: 100,
    walkAwayValue: 200,
    weightBp: 5000,
    concessionBudget: 1000,
  });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function createMessage(cookie, negotiationId) {
  const res = await request(app).post(`/api/negotiations/${negotiationId}/messages`).set('Cookie', cookie)
    .send({ content: 'Matrix test message' });
  expect(res.status).toBe(201);
  return res.body.id;
}

test('transcript is available only to the buyer organization and exports delivered messages', async () => {
  const owner = await newOrgSession('TranscriptOwner');
  const other = await newOrgSession('TranscriptOther');
  const negotiationId = await createNegotiation(owner.cookie);
  const messageId = await createMessage(owner.cookie, negotiationId);
  const url = `/api/negotiations/${negotiationId}/transcript`;

  await request(app).get(url).expect(401);
  await request(app).get(url).set('Cookie', other.cookie).expect(404);
  const response = await request(app).get(url).set('Cookie', owner.cookie)
    .expect(200).expect('Cache-Control', 'private, no-store');

  expect(response.body.messages).toEqual([{
    id: messageId,
    role: 'buyer',
    content: 'Matrix test message',
    visibleAt: expect.any(String),
  }]);
});

const negotiationReplaceBody = {
  name: 'Updated name',
  itemName: 'Updated item',
  itemDescription: null,
  supplierRepresentativeName: null,
  deadlineAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  plannedRounds: 12,
  policyProfile: 'balanced',
};

const issueReplaceBody = {
  issueKey: 'unit_price',
  valueKind: 'money',
  direction: 'lower_is_better',
  currency: 'INR',
  valueScale: 2,
  targetValue: 90,
  walkAwayValue: 180,
  weightBp: 6000,
  concessionBudget: 900,
};

// Each entry builds a fresh fixture (returning its URL) and supplies a
// schema-valid body per verb, so a cross-org 404 is never accidentally a
// 422 from a malformed request instead.
const RESOURCES = [
  {
    name: 'negotiation',
    async buildUrl(cookie) {
      const id = await createNegotiation(cookie);
      return `/api/negotiations/${id}`;
    },
    bodies: { PUT: negotiationReplaceBody, PATCH: { name: 'Patched name' } },
  },
  {
    name: 'issue',
    async buildUrl(cookie) {
      const negotiationId = await createNegotiation(cookie);
      const issueId = await createIssue(cookie, negotiationId);
      return `/api/negotiations/${negotiationId}/issues/${issueId}`;
    },
    bodies: { PUT: issueReplaceBody, PATCH: { notes: 'Patched note' } },
  },
  {
    name: 'message',
    async buildUrl(cookie) {
      const negotiationId = await createNegotiation(cookie);
      const messageId = await createMessage(cookie, negotiationId);
      return `/api/negotiations/${negotiationId}/messages/${messageId}`;
    },
    bodies: { PUT: { content: 'Replaced content' }, PATCH: { content: 'Patched content' } },
  },
];

const VERBS = ['GET', 'PUT', 'PATCH', 'DELETE'];

function issueRequest(cookie, verb, url, body) {
  const method = verb.toLowerCase();
  const r = request(app)[method](url).set('Cookie', cookie);
  return body ? r.send(body) : r;
}

describe('404 matrix: cross-org access is 404 on every resource x verb', () => {
  for (const resource of RESOURCES) {
    for (const verb of VERBS) {
      test(`${resource.name} ${verb}: org B gets 404 for org A's record`, async () => {
        const orgA = await newOrgSession(`XOrgA-${resource.name}-${verb}`);
        const orgB = await newOrgSession(`XOrgB-${resource.name}-${verb}`);
        const url = await resource.buildUrl(orgA.cookie);

        const res = await issueRequest(orgB.cookie, verb, url, resource.bodies[verb]);
        expect(res.status, `${resource.name} ${verb} cross-org`).toBe(404);
      });
    }
  }
});

describe('control: the same matrix against the CALLER\'S OWN fresh fixtures is never 404', () => {
  for (const resource of RESOURCES) {
    for (const verb of VERBS) {
      test(`${resource.name} ${verb}: org A gets a real response for its own record`, async () => {
        const orgA = await newOrgSession(`OwnOrgA-${resource.name}-${verb}`);
        const url = await resource.buildUrl(orgA.cookie);

        const res = await issueRequest(orgA.cookie, verb, url, resource.bodies[verb]);

        expect(res.status, `${resource.name} ${verb} same-org control`).not.toBe(404);
        expect(res.status).toBeLessThan(500);
      });
    }
  }
});
