// apps/api/routes/buyer/org.js
//
// Org info and teammate (membership) management. Every handler wraps its
// own withOrg unit of work per req.withOrg — see
// middleware/buyerSession.js on why the middleware doesn't hold a
// request-long transaction open.

import { Router } from 'express';
import { buyerSession, requireRole } from '../../middleware/buyerSession.js';
import { validateBody, validateParams } from '../../lib/validate.js';
import { membershipRoleUpdateSchema } from '../../schemas/org.js';
import { z } from 'zod';
import * as orgService from '../../services/org.js';

const router = Router();
router.use(buyerSession());

const membershipParamsSchema = z.object({ membershipId: z.uuid() });

router.get('/', async (req, res) => {
  const summary = await req.withOrg((tx) => orgService.getOrgSummary(tx, req.ctx.orgId));
  res.status(200).json(summary);
});

router.get('/members', async (req, res) => {
  const members = await req.withOrg((tx) => orgService.listMembers(tx, req.ctx.orgId));
  res.status(200).json({ members });
});

router.patch(
  '/members/:membershipId',
  requireRole('owner', 'admin'),
  validateParams(membershipParamsSchema),
  validateBody(membershipRoleUpdateSchema),
  async (req, res) => {
    const updated = await req.withOrg((tx) =>
      orgService.updateMemberRole(tx, req.ctx.orgId, req.params.membershipId, req.body.role),
    );
    res.status(200).json(updated);
  },
);

router.delete(
  '/members/:membershipId',
  requireRole('owner', 'admin'),
  validateParams(membershipParamsSchema),
  async (req, res) => {
    await req.withOrg((tx) => orgService.removeMember(tx, req.ctx.orgId, req.params.membershipId));
    res.status(204).end();
  },
);

export default router;
