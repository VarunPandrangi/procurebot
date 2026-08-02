// apps/api/test/concurrency.test.js
//
// test/tenant-isolation.test.js already proves this at the db/client.js
// layer (many interleaved withOrgContext calls never cross-contaminate a
// pooled connection). This is the same property one layer up — through
// real authenticated HTTP requests, exercising
// middleware/buyerSession.js's two-transaction resolution under
// concurrency, not just withOrgContext directly.

import { describe, test, expect, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { closeDb } from '../db/client.js';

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

async function newOrgWithNegotiation(label) {
  const email = uniqueEmail(label);
  const signup = await request(app).post('/api/auth/signup').send({
    email, password: 'correct horse battery staple', companyName: `${label} Co`,
  });
  const cookie = cookieFrom(signup);
  const neg = await request(app).post('/api/negotiations').set('Cookie', cookie).send({
    name: `${label} negotiation`, itemName: 'Widget', supplierEmail: uniqueEmail('supplier'),
  });
  return { cookie, orgId: signup.body.org.id, negotiationId: neg.body.id, name: `${label} negotiation` };
}

describe('concurrent requests from two orgs never cross-contaminate', () => {
  test('a burst of interleaved GET /api/negotiations/:id from org A and org B each only ever see their own data', async () => {
    const orgA = await newOrgWithNegotiation('ConcurrentA');
    const orgB = await newOrgWithNegotiation('ConcurrentB');

    const rounds = 40;
    const results = await Promise.all(
      Array.from({ length: rounds }, (_, i) => {
        const org = i % 2 === 0 ? orgA : orgB;
        return request(app).get(`/api/negotiations/${org.negotiationId}`).set('Cookie', org.cookie)
          .then((res) => ({ i, expectedOrgId: org.orgId, expectedName: org.name, res }));
      }),
    );

    for (const { i, expectedOrgId, expectedName, res } of results) {
      expect(res.status, `round ${i}`).toBe(200);
      expect(res.body.orgId, `round ${i} orgId`).toBe(expectedOrgId);
      expect(res.body.name, `round ${i} name`).toBe(expectedName);
    }
  });

  test('a burst of cross-org requests (A\'s session against B\'s id, and vice versa, interleaved with legitimate ones) never leaks a body', async () => {
    const orgA = await newOrgWithNegotiation('CrossBurstA');
    const orgB = await newOrgWithNegotiation('CrossBurstB');

    const rounds = 40;
    const results = await Promise.all(
      Array.from({ length: rounds }, (_, i) => {
        const legit = i % 2 === 0;
        const org = i % 4 < 2 ? orgA : orgB;
        const targetNegotiationId = legit ? org.negotiationId : (org === orgA ? orgB.negotiationId : orgA.negotiationId);
        return request(app).get(`/api/negotiations/${targetNegotiationId}`).set('Cookie', org.cookie)
          .then((res) => ({ i, legit, res }));
      }),
    );

    for (const { i, legit, res } of results) {
      if (legit) {
        expect(res.status, `round ${i} (legit)`).toBe(200);
      } else {
        expect(res.status, `round ${i} (cross-org)`).toBe(404);
        expect(res.body.name).toBeUndefined();
      }
    }
  });

  test('concurrent buyer session resolution (identity-context then org-context) is stable under load for a single user', async () => {
    const org = await newOrgWithNegotiation('SingleUserLoad');
    const rounds = 30;
    const results = await Promise.all(
      Array.from({ length: rounds }, () => request(app).get('/api/auth/me').set('Cookie', org.cookie)),
    );
    for (const res of results) {
      expect(res.status).toBe(200);
      expect(res.body.orgId).toBe(org.orgId);
    }
  });
});
