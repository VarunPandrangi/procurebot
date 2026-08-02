// apps/api/routes/buyer/issues.js
//
// Mounted at /api/negotiations/:id/issues with { mergeParams: true } so
// req.params.id (the negotiation) is available alongside req.params.issueId.

import { Router } from 'express';
import { z } from 'zod';
import { buyerSession } from '../../middleware/buyerSession.js';
import { validateBody, validateParams } from '../../lib/validate.js';
import { issueCreateSchema, issueReplaceSchema, issuePatchSchema } from '../../schemas/issues.js';
import * as issuesService from '../../services/issues.js';

const router = Router({ mergeParams: true });
router.use(buyerSession());

const negotiationParamsSchema = z.object({ id: z.uuid() });
const issueParamsSchema = z.object({ id: z.uuid(), issueId: z.uuid() });

router.get('/', validateParams(negotiationParamsSchema), async (req, res) => {
  const issues = await req.withOrg((tx) => issuesService.listIssues(tx, req.ctx.orgId, req.params.id));
  res.status(200).json({ issues });
});

router.post('/', validateParams(negotiationParamsSchema), validateBody(issueCreateSchema), async (req, res) => {
  const issue = await req.withOrg((tx) => issuesService.createIssue(tx, req.ctx.orgId, req.params.id, req.body));
  res.status(201).json(issue);
});

router.get('/:issueId', validateParams(issueParamsSchema), async (req, res) => {
  const issue = await req.withOrg((tx) => issuesService.getIssue(tx, req.ctx.orgId, req.params.id, req.params.issueId));
  res.status(200).json(issue);
});

router.put('/:issueId', validateParams(issueParamsSchema), validateBody(issueReplaceSchema), async (req, res) => {
  const issue = await req.withOrg((tx) =>
    issuesService.replaceIssue(tx, req.ctx.orgId, req.params.id, req.params.issueId, req.body));
  res.status(200).json(issue);
});

router.patch('/:issueId', validateParams(issueParamsSchema), validateBody(issuePatchSchema), async (req, res) => {
  const issue = await req.withOrg((tx) =>
    issuesService.patchIssue(tx, req.ctx.orgId, req.params.id, req.params.issueId, req.body));
  res.status(200).json(issue);
});

router.delete('/:issueId', validateParams(issueParamsSchema), async (req, res) => {
  await req.withOrg((tx) => issuesService.deleteIssue(tx, req.ctx.orgId, req.params.id, req.params.issueId));
  res.status(204).end();
});

export default router;
