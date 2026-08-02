// apps/api/routes/webhooks/resend.js
//
// Resend delivery-status callbacks. Requires RESEND_WEBHOOK_SECRET —
// with no secret configured there is nothing to verify against, so the
// endpoint refuses rather than trusting an unverified payload (503, not
// a silent no-op that would look like it worked).
//
// Reads req.rawBody, not req.body: signature verification is over the
// exact bytes Resend sent, and re-serializing the parsed JSON is not
// guaranteed to reproduce them. app.js's express.json({ verify }) option
// is what populates req.rawBody alongside the normal parsed req.body.

import { Router } from 'express';
import { verifySvixSignature } from '../../lib/svix.js';
import { lookupEmailTarget, withOrgContext } from '../../db/client.js';
import { supplierAccessTokens, orgInvites } from '../../db/schema.js';
import { eq } from 'drizzle-orm';

const router = Router();

// Resend's event types -> this schema's email_delivery_status enum.
// Anything else (e.g. email.opened, email.clicked) is acknowledged but
// not persisted — there's no column for it.
const STATUS_BY_EVENT_TYPE = {
  'email.sent': 'sent',
  'email.delivered': 'delivered',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
};

router.post('/', async (req, res) => {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(503).json({ error: { code: 'WEBHOOK_NOT_CONFIGURED', message: 'Webhook secret is not configured.' } });
  }

  const verified = verifySvixSignature({
    id: req.get('svix-id'),
    timestamp: req.get('svix-timestamp'),
    signatureHeader: req.get('svix-signature'),
    payload: req.rawBody || Buffer.from(''),
    secret,
  });
  if (!verified) {
    return res.status(401).json({ error: { code: 'INVALID_SIGNATURE', message: 'Signature verification failed.' } });
  }

  const event = req.body;
  const status = STATUS_BY_EVENT_TYPE[event?.type];
  const providerMessageId = event?.data?.email_id;

  if (!status || !providerMessageId) {
    // Acknowledged, not an error — an event type this app doesn't track.
    return res.status(200).json({ status: 'ignored' });
  }

  const target = await lookupEmailTarget(providerMessageId);
  if (!target) {
    return res.status(200).json({ status: 'unknown_message' });
  }

  await withOrgContext(target.row.orgId, (tx) => {
    const table = target.table === 'org_invites' ? orgInvites : supplierAccessTokens;
    const patch = { emailStatus: status };
    if (status === 'delivered') patch.emailDeliveredAt = new Date();
    return tx.update(table).set(patch).where(eq(table.id, target.row.id));
  });

  res.status(200).json({ status: 'ok' });
});

export default router;
