// apps/api/routes/buyer/auth.js
//
// Buyer-side auth: signup, login, magic link, logout, session info,
// email verification. Never shares a handler with routes/supplier/* —
// see .claude/rules/tenant-isolation.md and CLAUDE.md's request lifecycle.

import { Router } from 'express';
import { validateBody } from '../../lib/validate.js';
import { rateLimitMiddleware } from '../../lib/rateLimit.js';
import { BUYER_SESSION_COOKIE, cookieOptions, clearedCookieOptions } from '../../lib/cookies.js';
import { SESSION_TTL_MS, revokeSessionByRawToken } from '../../services/auth/sessions.js';
import { buyerSession } from '../../middleware/buyerSession.js';
import * as account from '../../services/auth/account.js';
import * as verification from '../../services/auth/verification.js';
import { sendVerificationEmail, sendMagicLinkEmail } from '../../services/email/index.js';
import {
  signupSchema,
  loginSchema,
  magicRequestSchema,
  magicConsumeSchema,
  verifyConfirmSchema,
} from '../../schemas/auth.js';

const router = Router();

function requestMeta(req) {
  return { ip: req.ip, userAgent: req.get('user-agent') || null };
}

function setSessionCookie(res, rawToken) {
  res.cookie(BUYER_SESSION_COOKIE, rawToken, cookieOptions(SESSION_TTL_MS));
}

function publicUser(user) {
  return { id: user.id, email: user.email, emailVerified: Boolean(user.emailVerifiedAt) };
}

router.post('/signup', validateBody(signupSchema), async (req, res) => {
  const result = await account.signup(req.body, requestMeta(req));
  setSessionCookie(res, result.rawSessionToken);
  await sendVerificationEmail({ to: result.user.email, rawToken: result.rawVerifyToken });
  res.status(201).json({
    user: publicUser(result.user),
    org: { id: result.org.id, name: result.org.name, slug: result.org.slug },
    role: result.membership.role,
  });
});

router.post(
  '/login',
  rateLimitMiddleware({ limit: 10, windowMs: 60_000, keyFn: (req) => `login:${req.ip}` }),
  validateBody(loginSchema),
  async (req, res) => {
    // Session fixation: whatever session cookie arrived with this
    // request is revoked, never promoted, regardless of whether the
    // credentials below turn out to be valid.
    await revokeSessionByRawToken(req.cookies?.[BUYER_SESSION_COOKIE]);
    const result = await account.login(req.body, requestMeta(req));
    setSessionCookie(res, result.rawSessionToken);
    res.status(200).json({
      user: publicUser(result.user),
      org: { id: result.org.id },
      role: result.membership.role,
    });
  },
);

router.post(
  '/magic/request',
  rateLimitMiddleware({ limit: 5, windowMs: 60_000, keyFn: (req) => `magic-request:${req.ip}` }),
  validateBody(magicRequestSchema),
  async (req, res) => {
    // Always 202, regardless of whether the address has an account — see
    // services/auth/account.js. Sending the email happens either way too
    // (the link works the same for signup or login); no-user-enumeration
    // holds because the response and timing don't differ, not because
    // the email is skipped.
    const { rawToken } = await account.requestMagicLink(req.body, requestMeta(req));
    await sendMagicLinkEmail({ to: req.body.email, rawToken });
    res.status(202).json({ status: 'ok' });
  },
);

router.post(
  '/magic/consume',
  rateLimitMiddleware({ limit: 10, windowMs: 60_000, keyFn: (req) => `magic-consume:${req.ip}` }),
  validateBody(magicConsumeSchema),
  async (req, res) => {
    await revokeSessionByRawToken(req.cookies?.[BUYER_SESSION_COOKIE]);
    const result = await account.consumeMagicLink(req.body, requestMeta(req));
    setSessionCookie(res, result.rawSessionToken);
    res.status(200).json({
      user: publicUser(result.user),
      org: { id: result.org.id },
      role: result.membership.role,
    });
  },
);

router.post('/logout', buyerSession({ required: false }), async (req, res) => {
  await revokeSessionByRawToken(req.cookies?.[BUYER_SESSION_COOKIE]);
  res.clearCookie(BUYER_SESSION_COOKIE, clearedCookieOptions());
  res.status(200).json({ status: 'ok' });
});

router.get('/me', buyerSession(), async (req, res) => {
  res.status(200).json({
    userId: req.ctx.userId,
    orgId: req.ctx.orgId,
    role: req.ctx.role,
    emailVerified: req.ctx.emailVerified,
  });
});

router.post(
  '/verify-email/resend',
  buyerSession(),
  rateLimitMiddleware({ limit: 3, windowMs: 60_000, keyFn: (req) => `verify-resend:${req.ctx.userId}` }),
  async (req, res) => {
    const result = await verification.resendEmailVerification(req.ctx.userId);
    if (!result.alreadyVerified) {
      await sendVerificationEmail({ to: result.email, rawToken: result.rawToken });
    }
    res.status(202).json({ status: 'ok', alreadyVerified: result.alreadyVerified });
  },
);

router.post('/verify-email/confirm', validateBody(verifyConfirmSchema), async (req, res) => {
  await verification.confirmEmailVerification(req.body.token);
  res.status(200).json({ status: 'ok' });
});

export default router;
