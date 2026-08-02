// apps/api/routes/buyer/negotiations.js
//
// Starts with just the reissue-access action, which commit 6 (supplier
// access) needs. Commit 7 extends this same file with full negotiation
// CRUD — kept as one file per resource, per the plan, rather than a
// throwaway name that gets replaced.

import { Router } from 'express';
import { z } from 'zod';
import { buyerSession, requireRole } from '../../middleware/buyerSession.js';
import { validateParams } from '../../lib/validate.js';
import * as supplierAccess from '../../services/supplierAccess.js';

const router = Router();
router.use(buyerSession());

const negotiationParamsSchema = z.object({ id: z.uuid() });

router.post(
  '/:id/reissue-access',
  requireRole('owner', 'admin'),
  validateParams(negotiationParamsSchema),
  async (req, res) => {
    await req.withOrg((tx) => supplierAccess.reissueAccess(tx, {
      orgId: req.ctx.orgId,
      negotiationId: req.params.id,
    }));
    // rawToken/rawCode are intentionally not returned here — commit 10
    // emails the new link and code, the same as every other invite.
    res.status(200).json({ status: 'ok' });
  },
);

export default router;
