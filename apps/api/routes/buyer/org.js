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
import { resolveProviderConfig } from '../../services/llmService.js';

const router = Router();
router.use(buyerSession());

const membershipParamsSchema = z.object({ membershipId: z.uuid() });

router.get('/', async (req, res) => {
  const summary = await req.withOrg((tx) => orgService.getOrgSummary(tx, req.ctx.orgId));
  res.status(200).json(summary);
});

// Read-only. apps/api/CLAUDE.md: an org's LLM key is "never returned to
// the client (not even masked in a GET response — return a boolean
// hasKey instead)". There is no per-org BYOK storage yet — resolveProviderConfig
// reads a single platform-wide key from the environment — so every org
// sees the same provider/model/hasKey today. That is still worth a real
// endpoint rather than a hardcoded frontend string: when per-org keys
// exist, this is the only place that needs to change.
router.get('/llm', (req, res) => {
  const config = resolveProviderConfig();
  res.status(200).json({
    provider: config.provider,
    model: config.model,
    hasKey: config.configured,
    keySource: config.keySource,
  });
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
