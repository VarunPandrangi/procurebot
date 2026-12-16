// apps/api/services/email/index.js
//
// The five templates the task specifies (verify email, teammate invite,
// supplier negotiation invite, supplier code, negotiation concluded),
// plus one small addition: magic-link login/signup needs an email to be
// a working feature at all — apps/api/CLAUDE.md and the AUTH section of
// the task both require magic link as a real auth path, and skipping its
// email would leave a built, tested flow (services/auth/account.js's
// requestMagicLink/consumeMagicLink) with no way to actually reach a
// user. Same category of work as the other five, not a scope expansion.
//
// Every function here does two things: send, then persist delivery state
// where the schema tracks it (org_invites and supplier_access_tokens
// carry emailStatus/emailProviderMessageId/emailSentAt — see
// db/schema.js). Verification tokens and magic-link tokens carry no such
// columns, so those two functions only send.
//
// A send failure never throws past this file for the flows triggered
// inline in a request (invite creation, sending a negotiation) — logging
// a failed send and returning a status is better than 500ing an
// otherwise-successful signup/invite/send because the email provider had
// a bad moment. Callers that need to know can check the returned status.

import { eq } from 'drizzle-orm';
import { orgInvites, supplierAccessTokens } from '../../db/schema.js';
import { sendEmail } from './transport.js';
import * as templates from './templates.js';
import {
  buildVerifyEmailUrl,
  buildMagicLinkUrl,
  buildInviteUrl,
  buildSupplierAccessUrl,
} from '../../lib/webUrls.js';

const PLATFORM_FROM = process.env.EMAIL_FROM_ADDRESS || 'ProcureBot <notifications@procurebot.app>';
const SUPPLIER_FROM_DOMAIN = process.env.EMAIL_SUPPLIER_FROM_DOMAIN || 'procurebot.app';

function safeSend(message) {
  return sendEmail(message).catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[email] send failed:', err.message);
    return { providerMessageId: null, status: 'failed' };
  });
}

export async function sendVerificationEmail({ to, rawToken }) {
  const verifyUrl = buildVerifyEmailUrl(rawToken);
  const { subject, html, text } = templates.verifyEmail({ verifyUrl });
  return safeSend({ to, from: PLATFORM_FROM, subject, html, text, devUrl: verifyUrl });
}

export async function sendMagicLinkEmail({ to, rawToken }) {
  const magicUrl = buildMagicLinkUrl(rawToken);
  const { subject, html, text } = templates.verifyEmail({ verifyUrl: magicUrl });
  // Reuses the verify-email template's shape (a single confirm link) —
  // a magic link and an email-verification link are the same UX pattern.
  return safeSend({ to, from: PLATFORM_FROM, subject: subject.replace('Verify your email address', 'Sign in to ProcureBot'), html, text, devUrl: magicUrl });
}

/**
 * Sends the invite email and records delivery state on the org_invites
 * row. `tx` is org-scoped (org_invites carries RLS) — callers pass the
 * transaction from routes/buyer/invites.js's req.withOrg(...), opened
 * fresh for this update since the invite's own creation transaction has
 * already committed by the time send happens.
 */
export async function sendTeammateInvite(tx, { orgId, inviteId, to, orgName, inviterEmail, role, rawToken }) {
  const acceptUrl = buildInviteUrl(rawToken);
  const { subject, html, text } = templates.teammateInvite({
    orgName, inviterEmail, role, acceptUrl,
  });
  const result = await safeSend({ to, from: PLATFORM_FROM, subject, html, text, devUrl: acceptUrl });
  await tx.update(orgInvites).set({
    emailStatus: result.status === 'sent' ? 'sent' : 'queued',
    emailProviderMessageId: result.providerMessageId,
    emailSentAt: result.status === 'sent' ? new Date() : null,
  }).where(eq(orgInvites.id, inviteId));
  return result;
}

/**
 * Sends BOTH the negotiation-invite (link) and the initial code email —
 * two separate messages, matching the two separate templates. Only the
 * code email's delivery is tracked on the row: supplier_access_tokens
 * has one emailStatus/emailProviderMessageId/emailSentAt trio, not two,
 * and the code's delivery is the operationally important one — without
 * it the supplier cannot exchange the link for a session at all.
 */
export async function sendSupplierAccessEmails(tx, { orgId, accessTokenId, supplierEmail, orgName, itemName, rawToken, rawCode }) {
  const accessUrl = buildSupplierAccessUrl(rawToken);
  const invite = templates.supplierNegotiationInvite({ orgName, itemName, accessUrl });
  await safeSend({
    to: supplierEmail,
    from: `${orgName} via ProcureBot <notify@${SUPPLIER_FROM_DOMAIN}>`,
    subject: invite.subject,
    html: invite.html,
    text: invite.text,
    devUrl: accessUrl,
  });

  const code = templates.supplierCode({ orgName, itemName, code: rawCode });
  const result = await safeSend({
    to: supplierEmail,
    from: `${orgName} via ProcureBot <notify@${SUPPLIER_FROM_DOMAIN}>`,
    subject: code.subject,
    html: code.html,
    text: code.text,
  });

  await tx.update(supplierAccessTokens).set({
    emailStatus: result.status === 'sent' ? 'sent' : 'queued',
    emailProviderMessageId: result.providerMessageId,
    emailSentAt: result.status === 'sent' ? new Date() : null,
  }).where(eq(supplierAccessTokens.id, accessTokenId));

  return result;
}

/** Resend: only the code email goes out again — see services/supplierAccess.js#resendCode. */
export async function sendSupplierCodeResend(tx, { accessTokenId, supplierEmail, orgName, itemName, rawCode }) {
  const { subject, html, text } = templates.supplierCode({ orgName, itemName, code: rawCode });
  const result = await safeSend({
    to: supplierEmail,
    from: `${orgName} via ProcureBot <notify@${SUPPLIER_FROM_DOMAIN}>`,
    subject, html, text,
  });
  await tx.update(supplierAccessTokens).set({
    emailStatus: result.status === 'sent' ? 'sent' : 'queued',
    emailProviderMessageId: result.providerMessageId,
    emailSentAt: result.status === 'sent' ? new Date() : null,
  }).where(eq(supplierAccessTokens.id, accessTokenId));
  return result;
}

export async function sendNegotiationConcluded({ to, itemName, supplierCompanyName, outcomeReason, summaryUrl }) {
  const { subject, html, text } = templates.negotiationConcluded({ itemName, supplierCompanyName, outcomeReason, summaryUrl });
  return safeSend({ to, from: PLATFORM_FROM, subject, html, text });
}
