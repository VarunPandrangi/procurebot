// apps/api/routes/supplier/access.js
//
// Public, unauthenticated by definition — the token in the URL is the
// credential. Never shares a handler with routes/buyer/* (CLAUDE.md,
// .claude/rules/tenant-isolation.md). GET is completely inert; see
// services/supplierAccess.js's file header for why that's load-bearing,
// not a nicety.

import { Router } from 'express';
import { validateBody, validateParams } from '../../lib/validate.js';
import { rateLimitMiddleware } from '../../lib/rateLimit.js';
import { accessTokenParamsSchema, codeSubmitSchema } from '../../schemas/supplierAccess.js';
import { notFound } from '../../lib/errors.js';
import { SUPPLIER_SESSION_COOKIE, cookieOptions } from '../../lib/cookies.js';
import * as supplierAccess from '../../services/supplierAccess.js';

const router = Router();

const SUPPLIER_SESSION_COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Inert: see services/supplierAccess.js#getAccessPreview. No middleware,
// no rate limit — a GET must never be the thing that locks a supplier
// out, and it performs no write for a scanner to even meaningfully abuse.
router.get('/:token', validateParams(accessTokenParamsSchema), async (req, res, next) => {
  const preview = await supplierAccess.getAccessPreview(req.params.token);
  if (!preview) return next(notFound('Access link'));
  res.status(200).json(preview);
});

router.post(
  '/:token/code',
  rateLimitMiddleware({ limit: 20, windowMs: 60_000, keyFn: (req) => `supplier-code:${req.ip}` }),
  validateParams(accessTokenParamsSchema),
  validateBody(codeSubmitSchema),
  async (req, res) => {
    const { rawSessionToken } = await supplierAccess.submitCode(
      { token: req.params.token, code: req.body.code },
      { ip: req.ip, userAgent: req.get('user-agent') || null },
    );
    res.cookie(SUPPLIER_SESSION_COOKIE, rawSessionToken, cookieOptions(SUPPLIER_SESSION_COOKIE_TTL_MS));
    res.status(200).json({ status: 'ok' });
  },
);

router.post(
  '/:token/resend',
  rateLimitMiddleware({ limit: 10, windowMs: 60_000, keyFn: (req) => `supplier-resend:${req.ip}` }),
  validateParams(accessTokenParamsSchema),
  async (req, res) => {
    await supplierAccess.resendCode(req.params.token);
    res.status(202).json({ status: 'ok' });
  },
);

export default router;
