// apps/api/services/email/transport.js
//
// Chooses a transport at call time (not at module load) so tests can
// flip RESEND_API_KEY on and off without re-importing anything: Resend
// when a key is configured, a console transport otherwise. RESEND_API_KEY
// is not in apps/api/.env — this app must work in dev and CI without it,
// per the task brief.
//
// CLAUDE.md: never log negotiation content, buyer or supplier emails, or
// API keys. The console transport's whole job is to make local dev
// usable without a real provider, so it logs the subject and a short
// preview of the body — enough to click through to the token link
// during manual testing — but never the recipient address.

import { Resend } from 'resend';

let resendClient;
function getResendClient() {
  if (!resendClient) resendClient = new Resend(process.env.RESEND_API_KEY);
  return resendClient;
}

async function sendViaResend({ to, from, subject, html, text, replyTo }) {
  const client = getResendClient();
  const { data, error } = await client.emails.send({
    from,
    to,
    subject,
    html,
    text,
    ...(replyTo ? { reply_to: replyTo } : {}),
  });
  if (error) {
    throw new Error(`Resend send failed: ${error.message || error.name || 'unknown error'}`);
  }
  return { providerMessageId: data.id, status: 'sent' };
}

async function sendViaConsole({ subject, html }) {
  const preview = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  // eslint-disable-next-line no-console
  console.log(`[email:dev-console] subject="${subject}" preview="${preview}"`);
  return { providerMessageId: `dev-console-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, status: 'sent' };
}

/**
 * `{ to, from, subject, html, text, replyTo }` -> `{ providerMessageId,
 * status }`. Never throws for "no provider configured" — falls back to
 * the console transport so signup/invite/etc. flows keep working in dev.
 */
export async function sendEmail(message) {
  if (process.env.RESEND_API_KEY) {
    return sendViaResend(message);
  }
  return sendViaConsole(message);
}
