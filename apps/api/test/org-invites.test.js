// apps/api/test/org-invites.test.js
//
// End-to-end through app.js: org summary/members, role-gated invite
// creation, last-owner protection, and the public invite-accept flow for
// both a brand-new email and an email that already has an account.

import { describe, test, expect, afterAll } from 'vitest';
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
  const setCookie = res.headers['set-cookie'] || [];
  const line = setCookie.find((c) => c.startsWith('pb_session='));
  expect(line).toBeDefined();
  return line.split(';')[0];
}

async function signupAndVerify(companyName) {
  const email = uniqueEmail('org');
  const signupRes = await request(app).post('/api/auth/signup').send({
    email, password: 'correct horse battery staple', companyName,
  });
  const cookie = cookieFrom(signupRes);

  // Mark the account verified directly through the confirm endpoint's
  // service, bypassing the not-yet-built email transport — this test
  // cares about the gate, not about how the token reaches an inbox.
  const { resendEmailVerification, confirmEmailVerification } = await import('../services/auth/verification.js');
  const { rawToken } = await resendEmailVerification(signupRes.body.user.id);
  await confirmEmailVerification(rawToken);

  return { email, cookie, orgId: signupRes.body.org.id };
}

describe('GET /api/org', () => {
  test('returns org name, plan, and member count for the caller\'s own org', async () => {
    const { cookie, orgId } = await signupAndVerify('Org Summary Co');
    const res = await request(app).get('/api/org').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(orgId);
    expect(res.body.plan.key).toBe('free');
    expect(res.body.memberCount).toBe(1);
  });

  test('with no session returns 401', async () => {
    const res = await request(app).get('/api/org');
    expect(res.status).toBe(401);
  });
});

describe('POST /api/org/invites', () => {
  test('an unverified owner cannot invite — 403 EMAIL_NOT_VERIFIED', async () => {
    const email = uniqueEmail('unverified');
    const signupRes = await request(app).post('/api/auth/signup').send({
      email, password: 'correct horse battery staple', companyName: 'Unverified Co',
    });
    const cookie = cookieFrom(signupRes);

    const res = await request(app).post('/api/org/invites').set('Cookie', cookie)
      .send({ email: uniqueEmail('invitee'), role: 'member' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
  });

  test('a verified owner creates an invite; a duplicate active invite for the same address is 409', async () => {
    const { cookie } = await signupAndVerify('Invite Co');
    const inviteeEmail = uniqueEmail('invitee');

    const first = await request(app).post('/api/org/invites').set('Cookie', cookie)
      .send({ email: inviteeEmail, role: 'member' });
    expect(first.status).toBe(201);
    expect(first.body.email).toBe(inviteeEmail);

    const dup = await request(app).post('/api/org/invites').set('Cookie', cookie)
      .send({ email: inviteeEmail, role: 'admin' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('INVITE_ALREADY_PENDING');
  });

  test('a member (not owner/admin) cannot create an invite', async () => {
    const { cookie: ownerCookie } = await signupAndVerify('Role Gate Co');
    const ownerMeRes = await request(app).get('/api/auth/me').set('Cookie', ownerCookie);
    const orgRes = await request(app).get('/api/org').set('Cookie', ownerCookie);

    // Issue an invite through the service directly to recover the raw
    // token — the HTTP route deliberately never returns it (commit 10
    // sends it by email instead).
    const invitesService = await import('../services/invites.js');
    const { withOrgContext } = await import('../db/client.js');
    const memberEmail = uniqueEmail('member');
    const { rawToken } = await withOrgContext(orgRes.body.id, (tx) =>
      invitesService.createInvite(tx, {
        orgId: orgRes.body.id,
        email: memberEmail,
        role: 'member',
        invitedByUserId: ownerMeRes.body.userId,
        planKey: 'free',
      }),
    );

    const acceptRes = await request(app).post(`/api/invites/${rawToken}/accept`)
      .send({ password: 'a brand new password' });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.role).toBe('member');
    const memberCookie = cookieFrom(acceptRes);

    const forbidden = await request(app).post('/api/org/invites').set('Cookie', memberCookie)
      .send({ email: uniqueEmail('someone-else'), role: 'member' });
    expect(forbidden.status).toBe(403);
  });
});

describe('invite accept — public, unauthenticated', () => {
  test('GET preview is inert and correct; unknown token is 404', async () => {
    const { cookie } = await signupAndVerify('Preview Co');
    const meRes = await request(app).get('/api/auth/me').set('Cookie', cookie);
    const inviteeEmail = uniqueEmail('preview-invitee');
    const invitesService = await import('../services/invites.js');
    const { withOrgContext } = await import('../db/client.js');
    const orgRes = await request(app).get('/api/org').set('Cookie', cookie);

    const { rawToken } = await withOrgContext(orgRes.body.id, (tx) =>
      invitesService.createInvite(tx, {
        orgId: orgRes.body.id, email: inviteeEmail, role: 'member', invitedByUserId: meRes.body.userId, planKey: 'free',
      }),
    );

    const preview = await request(app).get(`/api/invites/${rawToken}`);
    expect(preview.status).toBe(200);
    expect(preview.body.email).toBe(inviteeEmail);
    expect(preview.body.orgName).toBe('Preview Co');

    const missing = await request(app).get(`/api/invites/${'a'.repeat(32)}`);
    expect(missing.status).toBe(404);
  });

  test('an email that already has an account joins the new org with no password required', async () => {
    const { cookie: ownerCookie } = await signupAndVerify('Cross Org Inviter Co');
    const { email: existingEmail, cookie: existingCookie } = await signupAndVerify('Existing Account Co');
    const ownerMeRes = await request(app).get('/api/auth/me').set('Cookie', ownerCookie);

    const invitesService = await import('../services/invites.js');
    const { withOrgContext } = await import('../db/client.js');
    const orgRes = await request(app).get('/api/org').set('Cookie', ownerCookie);

    const { rawToken } = await withOrgContext(orgRes.body.id, (tx) =>
      invitesService.createInvite(tx, {
        orgId: orgRes.body.id, email: existingEmail, role: 'admin', invitedByUserId: ownerMeRes.body.userId, planKey: 'free',
      }),
    );

    const acceptRes = await request(app).post(`/api/invites/${rawToken}/accept`).send({});
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.orgId).toBe(orgRes.body.id);
    expect(acceptRes.body.role).toBe('admin');

    // The existing account's original org membership/session is
    // untouched by joining a second org.
    const me = await request(app).get('/api/auth/me').set('Cookie', existingCookie);
    expect(me.status).toBe(200);
  });
});

describe('last-owner protection', () => {
  test('removing the only owner is rejected with 409 LAST_OWNER', async () => {
    const { cookie } = await signupAndVerify('Last Owner Co');
    const meRes = await request(app).get('/api/auth/me').set('Cookie', cookie);
    const membersRes = await request(app).get('/api/org/members').set('Cookie', cookie);
    const ownMembership = membersRes.body.members.find((m) => m.userId === meRes.body.userId);

    const res = await request(app).delete(`/api/org/members/${ownMembership.membershipId}`).set('Cookie', cookie);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('LAST_OWNER');
  });
});
