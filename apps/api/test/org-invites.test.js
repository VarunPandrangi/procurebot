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

describe('GET /api/org/llm', () => {
  test('reports the provider and a boolean hasKey, never the key itself', async () => {
    const { cookie } = await signupAndVerify('LLM Settings Co');
    const res = await request(app).get('/api/org/llm').set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('provider');
    expect(res.body).toHaveProperty('model');
    expect(typeof res.body.hasKey).toBe('boolean');
    expect(res.body).toHaveProperty('keySource');
    // apps/api/CLAUDE.md: never return the key, not even masked. There is
    // no field on this response the raw key could hide inside, but the
    // strongest check is that its shape is exactly these four keys.
    expect(Object.keys(res.body).sort()).toEqual(['hasKey', 'keySource', 'model', 'provider']);
  });

  test('reflects that no key is configured in this dev environment', async () => {
    // apps/api/.env carries no LLM key by design (see docs/plans on the
    // negotiation engine) — this is the honest current state, not a
    // fixture-only assumption.
    const { cookie } = await signupAndVerify('LLM No Key Co');
    const res = await request(app).get('/api/org/llm').set('Cookie', cookie);
    expect(res.body.hasKey).toBe(false);
  });

  test('with no session returns 401', async () => {
    const res = await request(app).get('/api/org/llm');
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

// .claude/rules/tenant-isolation.md: every route touching tenant data
// needs a same-file 404 proof, org A's own ids alongside the cross-org
// ids. routes-tenant-isolation.test.js covers negotiations/issues/messages;
// these three routes live in org.js/invites.js instead, so they get their
// own matrix here rather than being silently left out. Each cell builds
// its own fresh fixture — a membership fixture consumed by DELETE can't
// be reused by a later PATCH cell.
describe('cross-org 404: org members and invites', () => {
  async function addAcceptedMember(ownerCookie, orgId, label) {
    const meRes = await request(app).get('/api/auth/me').set('Cookie', ownerCookie);
    const invitesService = await import('../services/invites.js');
    const { withOrgContext } = await import('../db/client.js');
    const memberEmail = uniqueEmail(label);
    const { rawToken } = await withOrgContext(orgId, (tx) =>
      invitesService.createInvite(tx, {
        orgId, email: memberEmail, role: 'member', invitedByUserId: meRes.body.userId, planKey: 'free',
      }),
    );
    const acceptRes = await request(app).post(`/api/invites/${rawToken}/accept`)
      .send({ password: 'a brand new password' });
    expect(acceptRes.status).toBe(200);
    const membersRes = await request(app).get('/api/org/members').set('Cookie', ownerCookie);
    const membership = membersRes.body.members.find((m) => m.email === memberEmail);
    return membership.membershipId;
  }

  async function createPendingInvite(ownerCookie, label) {
    const res = await request(app).post('/api/org/invites').set('Cookie', ownerCookie)
      .send({ email: uniqueEmail(label), role: 'member' });
    expect(res.status).toBe(201);
    return res.body.id;
  }

  test('PATCH /api/org/members/:membershipId — org B\'s membership is 404 to org A', async () => {
    const orgA = await signupAndVerify('Member Patch Cross A');
    const orgB = await signupAndVerify('Member Patch Cross B');
    const targetId = await addAcceptedMember(orgB.cookie, orgB.orgId, 'patch-cross-target');

    const res = await request(app).patch(`/api/org/members/${targetId}`).set('Cookie', orgA.cookie)
      .send({ role: 'admin' });
    expect(res.status).toBe(404);
  });

  test('control: PATCH /api/org/members/:membershipId on org A\'s own member succeeds', async () => {
    const orgA = await signupAndVerify('Member Patch Control');
    const targetId = await addAcceptedMember(orgA.cookie, orgA.orgId, 'patch-own-target');

    const res = await request(app).patch(`/api/org/members/${targetId}`).set('Cookie', orgA.cookie)
      .send({ role: 'admin' });
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('admin');
  });

  test('DELETE /api/org/members/:membershipId — org B\'s membership is 404 to org A', async () => {
    const orgA = await signupAndVerify('Member Delete Cross A');
    const orgB = await signupAndVerify('Member Delete Cross B');
    const targetId = await addAcceptedMember(orgB.cookie, orgB.orgId, 'delete-cross-target');

    const res = await request(app).delete(`/api/org/members/${targetId}`).set('Cookie', orgA.cookie);
    expect(res.status).toBe(404);
  });

  test('control: DELETE /api/org/members/:membershipId on org A\'s own member succeeds', async () => {
    const orgA = await signupAndVerify('Member Delete Control');
    const targetId = await addAcceptedMember(orgA.cookie, orgA.orgId, 'delete-own-target');

    const res = await request(app).delete(`/api/org/members/${targetId}`).set('Cookie', orgA.cookie);
    expect(res.status).toBe(204);
  });

  test('DELETE /api/org/invites/:inviteId — org B\'s invite is 404 to org A', async () => {
    const orgA = await signupAndVerify('Invite Delete Cross A');
    const orgB = await signupAndVerify('Invite Delete Cross B');
    const inviteId = await createPendingInvite(orgB.cookie, 'invite-delete-cross');

    const res = await request(app).delete(`/api/org/invites/${inviteId}`).set('Cookie', orgA.cookie);
    expect(res.status).toBe(404);
  });

  test('control: DELETE /api/org/invites/:inviteId on org A\'s own invite succeeds', async () => {
    const orgA = await signupAndVerify('Invite Delete Control');
    const inviteId = await createPendingInvite(orgA.cookie, 'invite-delete-own');

    const res = await request(app).delete(`/api/org/invites/${inviteId}`).set('Cookie', orgA.cookie);
    expect(res.status).toBe(204);
  });
});
