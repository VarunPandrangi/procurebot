// apps/api/routes/buyer/invites.js
//
// Two audiences in one concern, kept as two routers because they have
// completely different auth: `orgInvitesRouter` (mounted at
// /api/org/invites) manages invites an org already sent, and requires a
// buyer session with owner/admin role. `publicInvitesRouter` (mounted at
// /api/invites) is what the invited person hits from their email —
// unauthenticated by definition, since the token itself is the
// credential. GET is inert, matching the supplier access-link pattern in
// routes/supplier/access.js (commit 6).

import { Router } from 'express';
import { z } from 'zod';
import { buyerSession, requireRole, requireVerifiedEmail } from '../../middleware/buyerSession.js';
import { validateBody, validateParams } from '../../lib/validate.js';
import { inviteCreateSchema, acceptInviteSchema } from '../../schemas/org.js';
import { opaqueTokenSchema } from '../../schemas/common.js';
import { notFound } from '../../lib/errors.js';
import * as invitesService from '../../services/invites.js';
import * as orgService from '../../services/org.js';
import { BUYER_SESSION_COOKIE, cookieOptions } from '../../lib/cookies.js';
import { SESSION_TTL_MS, revokeSessionByRawToken } from '../../services/auth/sessions.js';
import { sendTeammateInvite } from '../../services/email/index.js';
import { withIdentityContext } from '../../db/client.js';
import { users } from '../../db/schema.js';
import { eq } from 'drizzle-orm';

export const orgInvitesRouter = Router();
orgInvitesRouter.use(buyerSession(), requireRole('owner', 'admin'));

orgInvitesRouter.post(
  '/',
  // requiresEmailVerificationToInvite is true on every plan in
  // packages/shared/plans.js today, so a static gate is faithful to
  // current config; if a future plan sets it false this becomes a
  // plan-aware check rather than a hardcoded one.
  requireVerifiedEmail,
  validateBody(inviteCreateSchema),
  async (req, res) => {
    let orgName;
    const { invite, rawToken } = await req.withOrg(async (tx) => {
      const summary = await orgService.getOrgSummary(tx, req.ctx.orgId);
      orgName = summary.name;
      return invitesService.createInvite(tx, {
        orgId: req.ctx.orgId,
        email: req.body.email,
        role: req.body.role,
        invitedByUserId: req.ctx.userId,
        planKey: summary.plan.key,
      });
    });

    const [inviter] = await withIdentityContext((tx) => tx.select({ email: users.email }).from(users).where(eq(users.id, req.ctx.userId)));
    // A fresh org-scoped transaction: the invite's own creation
    // transaction has already committed, and sending mustn't hold that
    // one open across a network call to the email provider.
    await req.withOrg((tx) => sendTeammateInvite(tx, {
      orgId: req.ctx.orgId,
      inviteId: invite.id,
      to: invite.email,
      orgName,
      inviterEmail: inviter?.email || 'A teammate',
      role: invite.role,
      rawToken,
    }));

    // rawToken itself is never returned to the client — it went out by
    // email, which is the only channel it should ever travel over.
    res.status(201).json({
      id: invite.id, email: invite.email, role: invite.role, expiresAt: invite.expiresAt,
    });
  },
);

orgInvitesRouter.get('/', async (req, res) => {
  const invites = await req.withOrg((tx) => invitesService.listInvites(tx, req.ctx.orgId));
  res.status(200).json({
    invites: invites.map((i) => ({ id: i.id, email: i.email, role: i.role, expiresAt: i.expiresAt })),
  });
});

const inviteParamsSchema = z.object({ inviteId: z.uuid() });

orgInvitesRouter.delete('/:inviteId', validateParams(inviteParamsSchema), async (req, res) => {
  await req.withOrg((tx) => invitesService.revokeInvite(tx, req.ctx.orgId, req.params.inviteId));
  res.status(204).end();
});

export const publicInvitesRouter = Router();

const tokenParamsSchema = z.object({ token: opaqueTokenSchema });

// Completely inert: resolves and returns, writes nothing. See
// services/invites.js#getInvitePreview.
publicInvitesRouter.get('/:token', validateParams(tokenParamsSchema), async (req, res, next) => {
  const preview = await invitesService.getInvitePreview(req.params.token);
  if (!preview) return next(notFound('Invite'));
  res.status(200).json(preview);
});

publicInvitesRouter.post(
  '/:token/accept',
  validateParams(tokenParamsSchema),
  validateBody(acceptInviteSchema),
  async (req, res) => {
    await revokeSessionByRawToken(req.cookies?.[BUYER_SESSION_COOKIE]);
    const result = await invitesService.acceptInvite(
      { token: req.params.token, password: req.body.password },
      { ip: req.ip, userAgent: req.get('user-agent') || null },
    );
    res.cookie(BUYER_SESSION_COOKIE, result.rawSessionToken, cookieOptions(SESSION_TTL_MS));
    res.status(200).json({ orgId: result.orgId, role: result.membership.role });
  },
);
