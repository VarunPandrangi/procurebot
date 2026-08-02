// apps/api/routes/supplier/negotiation.js
//
// No :negotiationId anywhere in this file, on purpose. req.ctx comes
// entirely from middleware/supplierSession.js's resolution of the
// pb_supplier_session cookie — there is nowhere for a supplier-supplied
// id to be read from, which is the structural form of "supplier-supplied
// orgId/negotiationId is ignored entirely." Never shares a handler with
// routes/buyer/*.

import { Router } from 'express';
import { supplierSession } from '../../middleware/supplierSession.js';
import { validateBody, validateQuery } from '../../lib/validate.js';
import { messageCreateSchema, messageListQuerySchema } from '../../schemas/messages.js';
import * as supplierNegotiation from '../../services/supplierNegotiation.js';
import { emitNewMessage } from '../../sockets/emit.js';
import { runBotTurn } from '../../services/botTurn.js';

const router = Router();
router.use(supplierSession());

router.get('/', async (req, res) => {
  const negotiation = await req.withOrg((tx) =>
    supplierNegotiation.getNegotiationForSupplier(tx, req.ctx));
  res.status(200).json(negotiation);
});

router.get('/messages', validateQuery(messageListQuerySchema), async (req, res) => {
  const messages = await req.withOrg((tx) =>
    supplierNegotiation.listMessagesForSupplier(tx, req.ctx, req.validatedQuery));
  res.status(200).json({ messages });
});

router.post('/messages', validateBody(messageCreateSchema), async (req, res) => {
  const message = await req.withOrg((tx) =>
    supplierNegotiation.createSupplierMessage(tx, req.ctx, req.body.content));
  emitNewMessage(req.app.locals.io, message);
  res.status(201).json(message);

  // The bot turn runs AFTER the response. It makes two model calls and
  // schedules its reply up to 180 seconds out, so making the supplier's
  // POST wait on it would couple their UI to our provider's latency for
  // no benefit — the reply is deliberately not immediate anyway.
  //
  // The .catch is mandatory, not defensive: an unhandled rejection after
  // the response has been sent takes the process down. runBotTurn never
  // sends anything to the supplier on a failure path, so swallowing here
  // costs a turn, never a leak. The reason is logged without negotiation
  // content, per CLAUDE.md.
  //
  // This is fire-and-forget in one process: a crash between the response
  // and the turn completing loses that turn silently. A durable job queue
  // is the fix, and is deliberately not in this change.
  runBotTurn({
    orgId: req.ctx.orgId,
    negotiationId: req.ctx.negotiationId,
    triggerMessageId: message.id,
    io: req.app.locals.io,
  }).catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[botTurn] failed:', err.message);
  });
});

export default router;
