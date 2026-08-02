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
});

export default router;
