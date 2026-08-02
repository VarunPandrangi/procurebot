// apps/api/routes/buyer/messages.js
//
// Mounted at /api/negotiations/:id/messages with { mergeParams: true }.
// Unfiltered — every message, including pending bot replies — per plan
// §7: the buyer sees everything plus the countdown; the audience-scoped
// filter is the SUPPLIER side (commit 8).

import { Router } from 'express';
import { z } from 'zod';
import { buyerSession } from '../../middleware/buyerSession.js';
import { validateBody, validateParams, validateQuery } from '../../lib/validate.js';
import { messageCreateSchema, messageUpdateSchema, messageListQuerySchema } from '../../schemas/messages.js';
import * as messagesService from '../../services/messages.js';
import { emitNewMessage } from '../../sockets/emit.js';

const router = Router({ mergeParams: true });
router.use(buyerSession());

const negotiationParamsSchema = z.object({ id: z.uuid() });
const messageParamsSchema = z.object({ id: z.uuid(), messageId: z.uuid() });

router.get('/', validateParams(negotiationParamsSchema), validateQuery(messageListQuerySchema), async (req, res) => {
  const messages = await req.withOrg((tx) =>
    messagesService.listMessages(tx, req.ctx.orgId, req.params.id, req.validatedQuery));
  res.status(200).json({ messages });
});

router.post('/', validateParams(negotiationParamsSchema), validateBody(messageCreateSchema), async (req, res) => {
  const message = await req.withOrg((tx) =>
    messagesService.createMessage(tx, req.ctx.orgId, req.params.id, req.ctx.userId, req.body.content));
  emitNewMessage(req.app.locals.io, message);
  res.status(201).json(message);
});

router.get('/:messageId', validateParams(messageParamsSchema), async (req, res) => {
  const message = await req.withOrg((tx) =>
    messagesService.getMessage(tx, req.ctx.orgId, req.params.id, req.params.messageId));
  res.status(200).json(message);
});

router.put('/:messageId', validateParams(messageParamsSchema), validateBody(messageUpdateSchema), async (req, res) => {
  const message = await req.withOrg((tx) =>
    messagesService.updateMessage(tx, req.ctx.orgId, req.params.id, req.params.messageId, req.body.content));
  res.status(200).json(message);
});

router.patch('/:messageId', validateParams(messageParamsSchema), validateBody(messageUpdateSchema), async (req, res) => {
  const message = await req.withOrg((tx) =>
    messagesService.updateMessage(tx, req.ctx.orgId, req.params.id, req.params.messageId, req.body.content));
  res.status(200).json(message);
});

router.delete('/:messageId', validateParams(messageParamsSchema), async (req, res) => {
  await req.withOrg((tx) => messagesService.deleteMessage(tx, req.ctx.orgId, req.params.id, req.params.messageId));
  res.status(204).end();
});

export default router;
