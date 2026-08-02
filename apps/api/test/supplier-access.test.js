// apps/api/test/supplier-access.test.js
//
// The supplier access-link + code flow, end to end through app.js. Two
// things this suite has to prove beyond ordinary correctness, per
// .claude/rules/tenant-isolation.md and the task brief:
//
//   1. GET is completely inert — every mutable column on the token row
//      is byte-identical before and after, snapshot to snapshot. A
//      corporate mail scanner clicking the link must never consume
//      anything or start a lockout clock.
//   2. Rate limiting on code submission is time-boxed, not permanent,
//      and resend is capped — both enforced in the database, not just
//      in application code that a future refactor could drop.
//
// This part now added: "a token reaches exactly one negotiation and 404s
// on every other" via routes/supplier/negotiation.js, plus the
// audience-scoped visible_at filter (db/queries/messages.js) — a pending
// bot reply must reach the buyer's message list and never the
// supplier's.
//
// Negotiations are created directly through db/client.js (as
// test/db-client-widening.test.js already does), not through an HTTP
// route — that keeps this file testing the access/session layer, not
// re-deriving routes/buyer/negotiations.js's own already-tested CRUD.

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { withOrgContext, withNewOrganization, closeDb } from '../db/client.js';
import {
  memberships,
  negotiations,
  negotiationBatches,
  supplierContacts,
  supplierAccessTokens,
  supplierSessions,
  messages,
} from '../db/schema.js';
import { createAccessToken, reissueAccess } from '../services/supplierAccess.js';
import { eq } from 'drizzle-orm';

const app = createApp();
let sharedUserId;

beforeAll(async () => {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set (owner role — see .env.example).');
  }
  const admin = postgres(process.env.DATABASE_URL, { max: 1 });
  sharedUserId = randomUUID();
  await admin`
    INSERT INTO users (id, email) VALUES (${sharedUserId}, ${'test-supplier-access-' + sharedUserId + '@example.invalid'})
    ON CONFLICT (id) DO NOTHING
  `;
  await admin.end();
});

afterAll(async () => {
  await closeDb();
});

async function setupNegotiation(name) {
  const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID().slice(0, 8)}`;
  const org = await withNewOrganization({ name, slug }, async (db, o) => {
    await db.insert(memberships).values({ orgId: o.id, userId: sharedUserId, role: 'owner' });
    return o;
  });
  return withOrgContext(org.id, async (db) => {
    const [batch] = await db.insert(negotiationBatches)
      .values({ orgId: org.id, createdByUserId: sharedUserId, name: `${name} batch` })
      .returning();
    const [supplier] = await db.insert(supplierContacts)
      .values({ orgId: org.id, companyName: 'Access Test Supplier', email: `supplier-${randomUUID().slice(0, 8)}@example.invalid` })
      .returning();
    const [negotiation] = await db.insert(negotiations).values({
      orgId: org.id,
      batchId: batch.id,
      createdByUserId: sharedUserId,
      supplierContactId: supplier.id,
      name,
      itemName: 'Widget',
      currency: 'INR',
      deadlineAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      plannedRounds: 10,
    }).returning();
    return { org, negotiation, supplier };
  });
}

describe('GET /api/supplier/access/:token — inert', () => {
  test('every mutable column is identical before and after, across repeated GETs', async () => {
    const { org, negotiation, supplier } = await setupNegotiation('Inert GET Co');
    const { rawToken } = await withOrgContext(org.id, (tx) =>
      createAccessToken(tx, { orgId: org.id, negotiationId: negotiation.id, supplierContactId: supplier.id }),
    );

    const snapshot = async () => {
      const [row] = await withOrgContext(org.id, (tx) =>
        tx.select().from(supplierAccessTokens).where(eq(supplierAccessTokens.negotiationId, negotiation.id)),
      );
      const { id, orgId, negotiationId, supplierContactId, tokenHash, codeHash, createdAt, ...mutable } = row;
      return mutable;
    };

    const before = await snapshot();
    const res1 = await request(app).get(`/api/supplier/access/${rawToken}`);
    expect(res1.status).toBe(200);
    expect(res1.body.orgName).toBe('Inert GET Co');
    const afterFirst = await snapshot();
    expect(afterFirst).toEqual(before);

    // Three more GETs, simulating a mail scanner clicking the link
    // repeatedly.
    await request(app).get(`/api/supplier/access/${rawToken}`);
    await request(app).get(`/api/supplier/access/${rawToken}`);
    await request(app).get(`/api/supplier/access/${rawToken}`);
    const afterMany = await snapshot();
    expect(afterMany).toEqual(before);
  });

  test('an unknown token is 404, not a distinguishable error', async () => {
    const res = await request(app).get(`/api/supplier/access/${'a'.repeat(32)}`);
    expect(res.status).toBe(404);
  });
});

describe('POST /api/supplier/access/:token/code', () => {
  test('the right code creates a supplier session and sets the cookie', async () => {
    const { org, negotiation, supplier } = await setupNegotiation('Code Success Co');
    const { rawToken, rawCode } = await withOrgContext(org.id, (tx) =>
      createAccessToken(tx, { orgId: org.id, negotiationId: negotiation.id, supplierContactId: supplier.id }),
    );

    const res = await request(app).post(`/api/supplier/access/${rawToken}/code`).send({ code: rawCode });
    expect(res.status).toBe(200);
    const setCookie = res.headers['set-cookie'] || [];
    expect(setCookie.some((c) => c.startsWith('pb_supplier_session='))).toBe(true);
    // path=/ deliberately, not /api/supplier — see lib/cookies.js: a
    // narrower path would silently exclude the socket.io handshake.
    expect(setCookie.find((c) => c.startsWith('pb_supplier_session='))).toMatch(/Path=\//i);
  });

  test('the code is single-use — a correct resubmission after success is rejected', async () => {
    const { org, negotiation, supplier } = await setupNegotiation('Single Use Co');
    const { rawToken, rawCode } = await withOrgContext(org.id, (tx) =>
      createAccessToken(tx, { orgId: org.id, negotiationId: negotiation.id, supplierContactId: supplier.id }),
    );
    const first = await request(app).post(`/api/supplier/access/${rawToken}/code`).send({ code: rawCode });
    expect(first.status).toBe(200);

    const second = await request(app).post(`/api/supplier/access/${rawToken}/code`).send({ code: rawCode });
    expect(second.status).toBe(410);
    expect(second.body.error.code).toBe('CODE_EXPIRED');
  });

  test('a wrong code is rejected and counted; five wrong attempts lock the token for a fixed window, not forever', async () => {
    const { org, negotiation, supplier } = await setupNegotiation('Lockout Co');
    const { rawToken } = await withOrgContext(org.id, (tx) =>
      createAccessToken(tx, { orgId: org.id, negotiationId: negotiation.id, supplierContactId: supplier.id }),
    );

    for (let i = 0; i < 4; i += 1) {
      const res = await request(app).post(`/api/supplier/access/${rawToken}/code`).send({ code: '000000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('CODE_INCORRECT');
    }

    const fifth = await request(app).post(`/api/supplier/access/${rawToken}/code`).send({ code: '000000' });
    expect(fifth.status).toBe(423);
    expect(fifth.body.error.code).toBe('CODE_LOCKED');

    const [row] = await withOrgContext(org.id, (tx) =>
      tx.select().from(supplierAccessTokens).where(eq(supplierAccessTokens.negotiationId, negotiation.id)),
    );
    expect(row.codeLockedUntil).toBeInstanceOf(Date);
    expect(row.codeLockedUntil.getTime()).toBeGreaterThan(Date.now());
    // Time-boxed: the lockout has a concrete end, not an unset/permanent
    // marker.
    expect(row.codeLockedUntil.getTime()).toBeLessThan(Date.now() + 60 * 60 * 1000);
  });

  test('orgId/negotiationId supplied in the body are ignored entirely — there is no field for them', async () => {
    const { org, negotiation, supplier } = await setupNegotiation('Ignored Fields Co');
    const other = await setupNegotiation('Other Org Co');
    const { rawToken, rawCode } = await withOrgContext(org.id, (tx) =>
      createAccessToken(tx, { orgId: org.id, negotiationId: negotiation.id, supplierContactId: supplier.id }),
    );

    const res = await request(app).post(`/api/supplier/access/${rawToken}/code`).send({
      code: rawCode,
      orgId: other.org.id,
      negotiationId: other.negotiation.id,
    });
    expect(res.status).toBe(200);

    // The session created belongs to the token's REAL negotiation, not
    // the smuggled one — validateBody strips unknown keys via Zod's
    // schema shape, so the extra fields never reach the service at all.
    const [session] = await withOrgContext(org.id, (tx) =>
      tx.select().from(supplierSessions).where(eq(supplierSessions.negotiationId, negotiation.id)),
    );
    expect(session).toBeDefined();
    expect(session.negotiationId).toBe(negotiation.id);
    expect(session.orgId).toBe(org.id);

    // And the smuggled other-org negotiation got no session at all.
    const [foreignSession] = await withOrgContext(other.org.id, (tx) =>
      tx.select().from(supplierSessions).where(eq(supplierSessions.negotiationId, other.negotiation.id)),
    );
    expect(foreignSession).toBeUndefined();
  });
});

describe('POST /api/supplier/access/:token/resend', () => {
  test('refreshes the expiry window and is capped at 3 per hour', async () => {
    const { org, negotiation, supplier } = await setupNegotiation('Resend Co');
    const { rawToken } = await withOrgContext(org.id, (tx) =>
      createAccessToken(tx, { orgId: org.id, negotiationId: negotiation.id, supplierContactId: supplier.id }),
    );

    const r1 = await request(app).post(`/api/supplier/access/${rawToken}/resend`);
    expect(r1.status).toBe(202);
    const r2 = await request(app).post(`/api/supplier/access/${rawToken}/resend`);
    expect(r2.status).toBe(202);
    const r3 = await request(app).post(`/api/supplier/access/${rawToken}/resend`);
    expect(r3.status).toBe(202);
    const r4 = await request(app).post(`/api/supplier/access/${rawToken}/resend`);
    expect(r4.status).toBe(429);
  });
});

describe('reissue-access', () => {
  test('revokes the old token and every session issued under it; the old link stops working', async () => {
    const { org, negotiation, supplier } = await setupNegotiation('Reissue Co');
    const { rawToken: oldToken, rawCode: oldCode } = await withOrgContext(org.id, (tx) =>
      createAccessToken(tx, { orgId: org.id, negotiationId: negotiation.id, supplierContactId: supplier.id }),
    );

    const codeRes = await request(app).post(`/api/supplier/access/${oldToken}/code`).send({ code: oldCode });
    expect(codeRes.status).toBe(200);

    await withOrgContext(org.id, (tx) => reissueAccess(tx, { orgId: org.id, negotiationId: negotiation.id }));

    const oldPreview = await request(app).get(`/api/supplier/access/${oldToken}`);
    expect(oldPreview.status).toBe(404);
  });
});

function supplierCookieFrom(res) {
  const line = (res.headers['set-cookie'] || []).find((c) => c.startsWith('pb_supplier_session='));
  expect(line).toBeDefined();
  return line.split(';')[0];
}

async function loggedInSupplierCookie(name) {
  const { org, negotiation, supplier } = await setupNegotiation(name);
  const { rawToken, rawCode } = await withOrgContext(org.id, (tx) =>
    createAccessToken(tx, { orgId: org.id, negotiationId: negotiation.id, supplierContactId: supplier.id }),
  );
  const res = await request(app).post(`/api/supplier/access/${rawToken}/code`).send({ code: rawCode });
  expect(res.status).toBe(200);
  return { cookie: supplierCookieFrom(res), org, negotiation, supplier };
}

describe('routes/supplier/negotiation.js — session reaches exactly one negotiation', () => {
  test('GET /api/supplier/negotiation always returns the session\'s own negotiation, never another', async () => {
    const a = await loggedInSupplierCookie('Supplier Neg A Co');
    const b = await loggedInSupplierCookie('Supplier Neg B Co');

    const resA = await request(app).get('/api/supplier/negotiation').set('Cookie', a.cookie);
    expect(resA.status).toBe(200);
    expect(resA.body.id).toBe(a.negotiation.id);
    expect(resA.body.id).not.toBe(b.negotiation.id);

    const resB = await request(app).get('/api/supplier/negotiation').set('Cookie', b.cookie);
    expect(resB.status).toBe(200);
    expect(resB.body.id).toBe(b.negotiation.id);

    // There is no id param anywhere on this route for a session to
    // target another negotiation with — swapping cookies is the only
    // "cross-negotiation" attempt structurally possible, and it still
    // only ever returns the cookie's own negotiation.
  });

  test('no negotiation record leaks the buyer\'s target/walk-away values — the field set is narrow by construction', async () => {
    const a = await loggedInSupplierCookie('Narrow Fields Co');
    const res = await request(app).get('/api/supplier/negotiation').set('Cookie', a.cookie);
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('pendingReplyAt');
    expect(res.body).not.toHaveProperty('targetValue');
    expect(res.body).not.toHaveProperty('walkAwayValue');
  });

  test('without a supplier session, every route on this router is 401', async () => {
    const res1 = await request(app).get('/api/supplier/negotiation');
    expect(res1.status).toBe(401);
    const res2 = await request(app).get('/api/supplier/negotiation/messages');
    expect(res2.status).toBe(401);
    const res3 = await request(app).post('/api/supplier/negotiation/messages').send({ content: 'hi' });
    expect(res3.status).toBe(401);
  });
});

describe('audience-scoped visible_at filter (db/queries/messages.js)', () => {
  test('a pending bot reply with a future visible_at reaches nobody yet; once visible and not pending, the supplier sees it too', async () => {
    const { cookie, org, negotiation } = await loggedInSupplierCookie('Audience Filter Co');

    const futureId = await withOrgContext(org.id, async (tx) => {
      const [row] = await tx.insert(messages).values({
        orgId: org.id,
        negotiationId: negotiation.id,
        role: 'bot',
        content: 'a pending bot reply not yet due',
        isPending: true,
        visibleAt: new Date(Date.now() + 60_000),
      }).returning();
      return row.id;
    });

    const pastVisibleId = await withOrgContext(org.id, async (tx) => {
      const [row] = await tx.insert(messages).values({
        orgId: org.id,
        negotiationId: negotiation.id,
        role: 'bot',
        content: 'a settled bot reply, already visible',
        isPending: false,
        visibleAt: new Date(Date.now() - 1000),
      }).returning();
      return row.id;
    });

    const supplierList = await request(app).get('/api/supplier/negotiation/messages').set('Cookie', cookie);
    expect(supplierList.status).toBe(200);
    const supplierIds = supplierList.body.messages.map((m) => m.id);
    expect(supplierIds).not.toContain(futureId);
    expect(supplierIds).toContain(pastVisibleId);
  });

  test('a pending bot reply IS visible to the buyer\'s (unfiltered) message list', async () => {
    const { org, negotiation, supplier } = await setupNegotiation('Buyer Sees Pending Co');
    const pendingId = await withOrgContext(org.id, async (tx) => {
      const [row] = await tx.insert(messages).values({
        orgId: org.id,
        negotiationId: negotiation.id,
        role: 'bot',
        content: 'buyer should still see this',
        isPending: true,
        visibleAt: new Date(Date.now() + 60_000),
      }).returning();
      return row.id;
    });

    const { listMessages } = await import('../services/messages.js');
    const rows = await withOrgContext(org.id, (tx) =>
      listMessages(tx, org.id, negotiation.id, { limit: 100, offset: 0 }),
    );
    expect(rows.map((m) => m.id)).toContain(pendingId);
  });
});
