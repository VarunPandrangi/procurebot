// apps/api/test/auth-session.test.js
//
// Two things not yet covered by test/buyer-auth.test.js (which already
// proves logout revokes server-side):
//
//   1. Cookie flags — httpOnly and sameSite=lax always; secure only
//      under NODE_ENV=production (lib/cookies.js). Pinned here so the
//      conditional can't drift back to always-on (breaks local dev over
//      plain http) or always-off (a real CLAUDE.md requirement) by
//      accident.
//   2. Session fixation — logging in while presenting an existing
//      session cookie must never promote that cookie; the old session is
//      revoked and a new one issued, so an attacker who fixed a victim's
//      pre-login cookie value gains nothing when the victim logs in.

import { describe, test, expect, afterAll, afterEach } from 'vitest';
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

function setCookieLineFor(res, name) {
  const line = (res.headers['set-cookie'] || []).find((c) => c.startsWith(`${name}=`));
  expect(line).toBeDefined();
  return line;
}

describe('session cookie flags', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = originalNodeEnv; });

  test('httpOnly and SameSite=Lax are always set, regardless of environment', async () => {
    const res = await request(app).post('/api/auth/signup').send({
      email: uniqueEmail('cookie-flags'), password: 'correct horse battery staple', companyName: 'Cookie Flags Co',
    });
    const line = setCookieLineFor(res, 'pb_session');
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/SameSite=Lax/i);
  });

  test('secure is absent outside production', async () => {
    process.env.NODE_ENV = 'test';
    const res = await request(app).post('/api/auth/signup').send({
      email: uniqueEmail('cookie-dev'), password: 'correct horse battery staple', companyName: 'Cookie Dev Co',
    });
    const line = setCookieLineFor(res, 'pb_session');
    expect(line).not.toMatch(/;\s*Secure/i);
  });

  test('secure is present under NODE_ENV=production — an always-secure cookie would silently break dev', async () => {
    process.env.NODE_ENV = 'production';
    const res = await request(app).post('/api/auth/signup').send({
      email: uniqueEmail('cookie-prod'), password: 'correct horse battery staple', companyName: 'Cookie Prod Co',
    });
    const line = setCookieLineFor(res, 'pb_session');
    expect(line).toMatch(/;\s*Secure/i);
  });
});

describe('session fixation', () => {
  test('logging in while presenting an existing session cookie revokes it and issues a new one, never promotes it', async () => {
    const email = uniqueEmail('fixation');
    const signupRes = await request(app).post('/api/auth/signup').send({
      email, password: 'the real password here', companyName: 'Fixation Co',
    });
    const preLoginCookie = setCookieLineFor(signupRes, 'pb_session').split(';')[0];

    // Confirm the pre-login cookie genuinely works before the fixation
    // attempt — otherwise "it stops working after login" would be
    // trivially true for the wrong reason.
    const meBefore = await request(app).get('/api/auth/me').set('Cookie', preLoginCookie);
    expect(meBefore.status).toBe(200);

    const loginRes = await request(app).post('/api/auth/login')
      .set('Cookie', preLoginCookie)
      .send({ email, password: 'the real password here' });
    expect(loginRes.status).toBe(200);
    const postLoginCookie = setCookieLineFor(loginRes, 'pb_session').split(';')[0];

    expect(postLoginCookie).not.toBe(preLoginCookie);

    const meWithOldCookie = await request(app).get('/api/auth/me').set('Cookie', preLoginCookie);
    expect(meWithOldCookie.status).toBe(401);

    const meWithNewCookie = await request(app).get('/api/auth/me').set('Cookie', postLoginCookie);
    expect(meWithNewCookie.status).toBe(200);
  });

  test('the same holds for magic-link consumption', async () => {
    const email = uniqueEmail('fixation-magic');
    const signupRes = await request(app).post('/api/auth/signup').send({
      email, password: 'correct horse battery staple', companyName: 'Fixation Magic Co',
    });
    const preLoginCookie = setCookieLineFor(signupRes, 'pb_session').split(';')[0];

    const { requestMagicLink } = await import('../services/auth/account.js');
    const { rawToken } = await requestMagicLink({ email }, {});

    const consumeRes = await request(app).post('/api/auth/magic/consume')
      .set('Cookie', preLoginCookie)
      .send({ token: rawToken });
    expect(consumeRes.status).toBe(200);
    const postConsumeCookie = setCookieLineFor(consumeRes, 'pb_session').split(';')[0];

    expect(postConsumeCookie).not.toBe(preLoginCookie);
    const meWithOldCookie = await request(app).get('/api/auth/me').set('Cookie', preLoginCookie);
    expect(meWithOldCookie.status).toBe(401);
  });
});
