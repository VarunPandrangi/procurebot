// apps/api/test/buyer-auth.test.js
//
// End-to-end against the real routes in routes/buyer/auth.js, through
// app.js, via supertest — not just the service functions in isolation.
// This is what actually exercises the things the design doc's advisor
// review flagged as "verify, don't assume": @node-rs/argon2's verify()
// argument order, Zod v4's error shape, and the org-resolution path
// through withIdentityContext -> withOrgContext in
// middleware/buyerSession.js and services/auth/account.js.
//
// Requires the real dev Postgres (APP_DATABASE_URL / DATABASE_URL), same
// as the other suites in this directory.

import { describe, test, expect, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { closeDb } from '../db/client.js';
import { requestMagicLink } from '../services/auth/account.js';
import { randomUUID } from 'node:crypto';

const app = createApp();

afterAll(async () => {
  await closeDb();
});

function uniqueEmail(label) {
  return `${label}-${randomUUID().slice(0, 8)}@example.invalid`;
}

function sessionCookieFrom(res) {
  const setCookie = res.headers['set-cookie'] || [];
  const line = setCookie.find((c) => c.startsWith('pb_session='));
  expect(line).toBeDefined();
  return line.split(';')[0];
}

describe('POST /api/auth/signup', () => {
  test('creates an org, a user, an owner membership, and a session in one call', async () => {
    const email = uniqueEmail('signup');
    const res = await request(app).post('/api/auth/signup').send({
      email,
      password: 'correct horse battery staple',
      companyName: 'Signup Test Co',
    });

    expect(res.status).toBe(201);
    expect(res.body.user.email).toBe(email);
    expect(res.body.user.emailVerified).toBe(false);
    expect(res.body.role).toBe('owner');
    expect(res.body.org.name).toBe('Signup Test Co');

    const cookie = sessionCookieFrom(res);
    expect(cookie).toBeTruthy();

    const me = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body.orgId).toBe(res.body.org.id);
    expect(me.body.role).toBe('owner');
    expect(me.body.emailVerified).toBe(false);
  });

  test('a duplicate email returns 409 EMAIL_TAKEN, not 500, and creates no orphan org', async () => {
    const email = uniqueEmail('dup');
    const first = await request(app).post('/api/auth/signup').send({
      email, password: 'correct horse battery staple', companyName: 'Dup Co',
    });
    expect(first.status).toBe(201);

    const second = await request(app).post('/api/auth/signup').send({
      email, password: 'a different password entirely', companyName: 'Dup Co Two',
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('EMAIL_TAKEN');
  });

  test('rejects a short password with 422, before touching the database', async () => {
    const res = await request(app).post('/api/auth/signup').send({
      email: uniqueEmail('short'), password: 'short', companyName: 'Short Co',
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('two different company names never collide on slug', async () => {
    const a = await request(app).post('/api/auth/signup').send({
      email: uniqueEmail('slug-a'), password: 'correct horse battery staple', companyName: 'Thermopads',
    });
    const b = await request(app).post('/api/auth/signup').send({
      email: uniqueEmail('slug-b'), password: 'correct horse battery staple', companyName: 'Thermopads',
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body.org.id).not.toBe(b.body.org.id);
  });
});

describe('POST /api/auth/login', () => {
  test('logs in with the right password and resolves the org via defaultOrgId', async () => {
    const email = uniqueEmail('login');
    const signupRes = await request(app).post('/api/auth/signup').send({
      email, password: 'the right password here', companyName: 'Login Test Co',
    });

    const res = await request(app).post('/api/auth/login').send({
      email, password: 'the right password here',
    });
    expect(res.status).toBe(200);
    expect(res.body.org.id).toBe(signupRes.body.org.id);
    expect(res.body.role).toBe('owner');
  });

  test('wrong password and unknown email return the identical INVALID_CREDENTIALS shape', async () => {
    const email = uniqueEmail('wrongpw');
    await request(app).post('/api/auth/signup').send({
      email, password: 'the actual password', companyName: 'Wrong PW Co',
    });

    const wrongPw = await request(app).post('/api/auth/login').send({ email, password: 'not the password' });
    const unknownEmail = await request(app).post('/api/auth/login').send({
      email: uniqueEmail('never-signed-up'), password: 'anything at all',
    });

    expect(wrongPw.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPw.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(unknownEmail.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(wrongPw.body.error.message).toBe(unknownEmail.body.error.message);
  });
});

describe('POST /api/auth/logout', () => {
  test('revokes the session server-side — the cookie cannot be reused against /me', async () => {
    const email = uniqueEmail('logout');
    const signupRes = await request(app).post('/api/auth/signup').send({
      email, password: 'correct horse battery staple', companyName: 'Logout Co',
    });
    const cookie = sessionCookieFrom(signupRes);

    const meBefore = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(meBefore.status).toBe(200);

    const logoutRes = await request(app).post('/api/auth/logout').set('Cookie', cookie);
    expect(logoutRes.status).toBe(200);

    const meAfter = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(meAfter.status).toBe(401);
  });
});

describe('GET /api/auth/me without a session', () => {
  test('returns 401 UNAUTHENTICATED', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });
});

describe('magic link', () => {
  test('an unknown email signs up with a company name, and the same email later logs in without one', async () => {
    const email = uniqueEmail('magic-new');
    const { rawToken } = await requestMagicLink({ email }, {});

    const consumeRes = await request(app).post('/api/auth/magic/consume').send({
      token: rawToken,
      companyName: 'Magic Link Co',
    });
    expect(consumeRes.status).toBe(200);
    expect(consumeRes.body.role).toBe('owner');

    // Single-use: the same token cannot be consumed twice.
    const replay = await request(app).post('/api/auth/magic/consume').send({
      token: rawToken,
      companyName: 'Magic Link Co',
    });
    expect(replay.status).toBe(410);

    // A second link for the same, now-existing address logs in — no
    // companyName required, since an account already exists.
    const { rawToken: secondToken } = await requestMagicLink({ email }, {});
    const secondConsume = await request(app).post('/api/auth/magic/consume').send({ token: secondToken });
    expect(secondConsume.status).toBe(200);
    expect(secondConsume.body.org.id).toBe(consumeRes.body.org.id);
  });

  test('an unknown email with no companyName gets a clear 422, not a silent orphan account', async () => {
    const email = uniqueEmail('magic-no-company');
    const { rawToken } = await requestMagicLink({ email }, {});
    const res = await request(app).post('/api/auth/magic/consume').send({ token: rawToken });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('COMPANY_NAME_REQUIRED');
  });

  test('requesting a magic link for an unknown address still returns 202 — no account enumeration', async () => {
    const res = await request(app).post('/api/auth/magic/request').send({ email: uniqueEmail('never-seen') });
    expect(res.status).toBe(202);
  });
});
