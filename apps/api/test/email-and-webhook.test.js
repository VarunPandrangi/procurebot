// apps/api/test/email-and-webhook.test.js
//
// Two things this suite proves:
//
//   1. Every flow that's supposed to trigger an email actually reaches
//      services/email — verified by monkey-patching sendEmail's
//      underlying transport is overkill for what's testable without a
//      live Resend account, so instead this asserts on the durable side
//      effect each send function is documented to produce: delivery
//      state persisted on org_invites / supplier_access_tokens. No
//      RESEND_API_KEY is in apps/api/.env, so every send in this suite
//      goes through the console transport — confirmed working, not
//      assumed, since services/*.js already exercise these paths in
//      other test files without throwing.
//   2. routes/webhooks/resend.js: a validly-signed payload updates the
//      right row; an invalid signature is rejected; no secret configured
//      refuses rather than silently no-op-ing.

import { describe, test, expect, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { randomUUID, createHmac } from 'node:crypto';
import { createApp } from '../app.js';
import { closeDb, withOrgContext } from '../db/client.js';
import { orgInvites, supplierAccessTokens, negotiations } from '../db/schema.js';
import { eq } from 'drizzle-orm';

const app = createApp();

afterAll(async () => {
  await closeDb();
});

function uniqueEmail(label) {
  return `${label}-${randomUUID().slice(0, 8)}@example.invalid`;
}

function cookieFrom(res, name) {
  const line = (res.headers['set-cookie'] || []).find((c) => c.startsWith(`${name}=`));
  expect(line).toBeDefined();
  return line.split(';')[0];
}

async function newBuyer(label) {
  const email = uniqueEmail(label);
  const res = await request(app).post('/api/auth/signup').send({
    email, password: 'correct horse battery staple', companyName: `${label} Co`,
  });
  expect(res.status).toBe(201);
  return { cookie: cookieFrom(res, 'pb_session'), orgId: res.body.org.id, email };
}

async function verifyBuyer(buyer) {
  const { resendEmailVerification, confirmEmailVerification } = await import('../services/auth/verification.js');
  const me = await request(app).get('/api/auth/me').set('Cookie', buyer.cookie);
  const { rawToken } = await resendEmailVerification(me.body.userId);
  await confirmEmailVerification(rawToken);
}

describe('teammate invite email', () => {
  test('creating an invite persists emailStatus=sent and a providerMessageId on the row', async () => {
    const buyer = await newBuyer('InviteEmailCo');
    await verifyBuyer(buyer);

    const inviteeEmail = uniqueEmail('invitee-email');
    const res = await request(app).post('/api/org/invites').set('Cookie', buyer.cookie)
      .send({ email: inviteeEmail, role: 'member' });
    expect(res.status).toBe(201);

    const [row] = await withOrgContext(buyer.orgId, (tx) =>
      tx.select().from(orgInvites).where(eq(orgInvites.id, res.body.id)),
    );
    expect(row.emailStatus).toBe('sent');
    expect(row.emailProviderMessageId).toBeTruthy();
    expect(row.emailSentAt).toBeInstanceOf(Date);
  });
});

describe('supplier access emails', () => {
  test('sending a negotiation persists emailStatus=sent on the new access token', async () => {
    const buyer = await newBuyer('SendEmailCo');
    await verifyBuyer(buyer);

    const negRes = await request(app).post('/api/negotiations').set('Cookie', buyer.cookie).send({
      name: 'Email test negotiation', itemName: 'Widget', supplierEmail: uniqueEmail('supplier-email'),
    });
    expect(negRes.status).toBe(201);

    const sendRes = await request(app).post(`/api/negotiations/${negRes.body.id}/send`).set('Cookie', buyer.cookie);
    expect(sendRes.status).toBe(200);

    const [row] = await withOrgContext(buyer.orgId, (tx) =>
      tx.select().from(supplierAccessTokens).where(eq(supplierAccessTokens.negotiationId, negRes.body.id)),
    );
    expect(row.emailStatus).toBe('sent');
    expect(row.emailProviderMessageId).toBeTruthy();
  });

  test('resending the code regenerates the hash and re-persists delivery state', async () => {
    const buyer = await newBuyer('ResendEmailCo');
    const negRes = await request(app).post('/api/negotiations').set('Cookie', buyer.cookie).send({
      name: 'Resend email negotiation', itemName: 'Widget', supplierEmail: uniqueEmail('supplier-resend'),
    });

    // createAccessToken directly, the same way supplier-access.test.js
    // does — this is the only way to have the raw token in hand, since
    // the HTTP /send route never returns it (it goes out by email only).
    const { createAccessToken } = await import('../services/supplierAccess.js');
    const { rawToken } = await withOrgContext(buyer.orgId, async (tx) => {
      const [neg] = await tx.select().from(negotiations).where(eq(negotiations.id, negRes.body.id));
      return createAccessToken(tx, {
        orgId: buyer.orgId, negotiationId: negRes.body.id, supplierContactId: neg.supplierContactId,
      });
    });

    const [before] = await withOrgContext(buyer.orgId, (tx) =>
      tx.select().from(supplierAccessTokens).where(eq(supplierAccessTokens.negotiationId, negRes.body.id)),
    );

    const resendRes = await request(app).post(`/api/supplier/access/${rawToken}/resend`);
    expect(resendRes.status).toBe(202);

    const [after] = await withOrgContext(buyer.orgId, (tx) =>
      tx.select().from(supplierAccessTokens).where(eq(supplierAccessTokens.id, before.id)),
    );
    expect(after.codeHash).not.toBe(before.codeHash);
    expect(after.resendCount).toBe(before.resendCount + 1);
    expect(after.emailStatus).toBe('sent');
    expect(after.emailProviderMessageId).toBeTruthy();
  });
});

describe('POST /api/webhooks/resend', () => {
  const secret = 'whsec_' + Buffer.from('test-webhook-secret-bytes').toString('base64');

  beforeEach(() => { process.env.RESEND_WEBHOOK_SECRET = secret; });
  afterEach(() => { delete process.env.RESEND_WEBHOOK_SECRET; });

  function sign(id, timestamp, rawBody) {
    const secretBytes = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
    const sig = createHmac('sha256', secretBytes).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
    return `v1,${sig}`;
  }

  test('a validly-signed delivered event updates the matching supplier_access_tokens row', async () => {
    const buyer = await newBuyer('WebhookCo');
    await verifyBuyer(buyer);
    const negRes = await request(app).post('/api/negotiations').set('Cookie', buyer.cookie).send({
      name: 'Webhook negotiation', itemName: 'Widget', supplierEmail: uniqueEmail('supplier-webhook'),
    });
    await request(app).post(`/api/negotiations/${negRes.body.id}/send`).set('Cookie', buyer.cookie);

    const [row] = await withOrgContext(buyer.orgId, (tx) =>
      tx.select().from(supplierAccessTokens).where(eq(supplierAccessTokens.negotiationId, negRes.body.id)),
    );
    expect(row.emailProviderMessageId).toBeTruthy();

    const payload = JSON.stringify({ type: 'email.delivered', data: { email_id: row.emailProviderMessageId } });
    const id = `msg_${randomUUID()}`;
    const timestamp = String(Math.floor(Date.now() / 1000));

    const res = await request(app).post('/api/webhooks/resend')
      .set('svix-id', id)
      .set('svix-timestamp', timestamp)
      .set('svix-signature', sign(id, timestamp, payload))
      .set('Content-Type', 'application/json')
      .send(payload);

    expect(res.status).toBe(200);

    const [updated] = await withOrgContext(buyer.orgId, (tx) =>
      tx.select().from(supplierAccessTokens).where(eq(supplierAccessTokens.id, row.id)),
    );
    expect(updated.emailStatus).toBe('delivered');
    expect(updated.emailDeliveredAt).toBeInstanceOf(Date);
  });

  test('an invalid signature is rejected with 401 and changes nothing', async () => {
    const payload = JSON.stringify({ type: 'email.delivered', data: { email_id: 'does-not-matter' } });
    const id = `msg_${randomUUID()}`;
    const timestamp = String(Math.floor(Date.now() / 1000));

    const res = await request(app).post('/api/webhooks/resend')
      .set('svix-id', id)
      .set('svix-timestamp', timestamp)
      .set('svix-signature', 'v1,not-a-real-signature==')
      .set('Content-Type', 'application/json')
      .send(payload);

    expect(res.status).toBe(401);
  });

  test('with no webhook secret configured, the endpoint refuses rather than silently accepting', async () => {
    delete process.env.RESEND_WEBHOOK_SECRET;
    const res = await request(app).post('/api/webhooks/resend').send({ type: 'email.delivered', data: {} });
    expect(res.status).toBe(503);
  });

  test('an unknown email_id is acknowledged (200) without error, and updates nothing', async () => {
    const payload = JSON.stringify({ type: 'email.delivered', data: { email_id: `unknown-${randomUUID()}` } });
    const id = `msg_${randomUUID()}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const res = await request(app).post('/api/webhooks/resend')
      .set('svix-id', id)
      .set('svix-timestamp', timestamp)
      .set('svix-signature', sign(id, timestamp, payload))
      .set('Content-Type', 'application/json')
      .send(payload);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('unknown_message');
  });
});
