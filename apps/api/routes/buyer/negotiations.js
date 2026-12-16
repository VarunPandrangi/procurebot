// apps/api/routes/buyer/negotiations.js

import { Router } from 'express';
import { buyerSession, requireRole, requireVerifiedEmail } from '../../middleware/buyerSession.js';
import { validateBody, validateParams, validateQuery } from '../../lib/validate.js';
import {
  negotiationCreateSchema,
  negotiationReplaceSchema,
  negotiationPatchSchema,
  negotiationListQuerySchema,
  negotiationCloseSchema,
  negotiationIdParamsSchema,
} from '../../schemas/negotiations.js';
import * as negotiationsService from '../../services/negotiations.js';
import * as negotiationState from '../../services/negotiationState.js';
import * as supplierAccess from '../../services/supplierAccess.js';
import { listMessagesForAudience } from '../../db/queries/messages.js';

const router = Router();
router.use(buyerSession());

router.get('/', validateQuery(negotiationListQuerySchema), async (req, res) => {
  const { rows, total } = await req.withOrg((tx) =>
    negotiationsService.listNegotiations(tx, req.ctx.orgId, req.validatedQuery));
  res.status(200).json({ negotiations: rows, total });
});

router.post('/', validateBody(negotiationCreateSchema), async (req, res) => {
  const { negotiation } = await req.withOrg((tx) =>
    negotiationsService.createNegotiation(tx, req.ctx.orgId, req.ctx.userId, req.body));
  res.status(201).json(negotiation);
});

router.get('/:id', validateParams(negotiationIdParamsSchema), async (req, res) => {
  const negotiation = await req.withOrg((tx) =>
    negotiationsService.getNegotiationWithSupplier(tx, req.ctx.orgId, req.params.id));
  res.status(200).json(negotiation);
});

router.get('/:id/transcript', validateParams(negotiationIdParamsSchema), async (req, res) => {
  const orgId = req.ctx.orgId;
  const negotiationId = req.params.id;
  const transcript = await req.withOrg(async (tx) => {
    const negotiation = await negotiationsService.getNegotiationWithSupplier(tx, orgId, negotiationId);
    const rows = await listMessagesForAudience(tx, { orgId, negotiationId, audience: 'supplier' });
    return {
      name: negotiation.name,
      itemName: negotiation.itemName,
      supplierName: negotiation.supplierCompanyName ?? negotiation.supplierEmail,
      status: negotiation.status,
      messages: rows.map(({ id, role, content, visibleAt }) => ({ id, role, content, visibleAt })),
    };
  });
  res.set('Cache-Control', 'private, no-store').json(transcript);
});

// Everything the negotiation view needs that isn't the transcript:
// per-issue positions against target and floor, the concession ledger,
// and the bot's most recent decision with the rationale its own code
// wrote. Buyer-only by construction — see services/negotiationState.js
// on why there is deliberately no supplier equivalent.
router.get('/:id/state', validateParams(negotiationIdParamsSchema), async (req, res) => {
  const state = await req.withOrg((tx) =>
    negotiationState.getNegotiationState(tx, req.ctx.orgId, req.params.id));
  res.status(200).json(state);
});

router.put('/:id', validateParams(negotiationIdParamsSchema), validateBody(negotiationReplaceSchema), async (req, res) => {
  const negotiation = await req.withOrg((tx) =>
    negotiationsService.replaceNegotiation(tx, req.ctx.orgId, req.params.id, req.body));
  res.status(200).json(negotiation);
});

router.patch('/:id', validateParams(negotiationIdParamsSchema), validateBody(negotiationPatchSchema), async (req, res) => {
  const negotiation = await req.withOrg((tx) =>
    negotiationsService.patchNegotiation(tx, req.ctx.orgId, req.params.id, req.body));
  res.status(200).json(negotiation);
});

router.delete('/:id', validateParams(negotiationIdParamsSchema), async (req, res) => {
  await req.withOrg((tx) => negotiationsService.softDeleteNegotiation(tx, req.ctx.orgId, req.params.id, req.ctx.userId));
  res.status(204).end();
});

router.post(
  '/:id/send',
  requireVerifiedEmail,
  validateParams(negotiationIdParamsSchema),
  async (req, res) => {
    const result = await req.withOrg((tx) => negotiationsService.sendNegotiation(tx, req.ctx.orgId, req.params.id));
    // rawToken/rawCode are intentionally not returned — commit 10 emails them.
    res.status(200).json({ negotiation: result.negotiation });
  },
);

router.post(
  '/:id/close',
  validateParams(negotiationIdParamsSchema),
  validateBody(negotiationCloseSchema),
  async (req, res) => {
    const negotiation = await req.withOrg((tx) =>
      negotiationsService.closeNegotiation(tx, req.ctx.orgId, req.params.id, req.body.outcomeReason, req.ctx.userId));
    res.status(200).json(negotiation);
  },
);

// The "carry on" half of the intervene action. The bot escalated and
// stopped; this puts the negotiation back to active so the next supplier
// message runs a turn again. Idempotent — resuming a negotiation that
// isn't escalated returns it unchanged rather than erroring.
router.post(
  '/:id/resume',
  validateParams(negotiationIdParamsSchema),
  async (req, res) => {
    const negotiation = await req.withOrg((tx) =>
      negotiationsService.resumeNegotiation(tx, req.ctx.orgId, req.params.id));
    res.status(200).json(negotiation);
  },
);

router.post(
  '/:id/reissue-access',
  requireRole('owner', 'admin'),
  validateParams(negotiationIdParamsSchema),
  async (req, res) => {
    await req.withOrg((tx) => supplierAccess.reissueAccess(tx, {
      orgId: req.ctx.orgId,
      negotiationId: req.params.id,
    }));
    res.status(200).json({ status: 'ok' });
  },
);

export default router;
