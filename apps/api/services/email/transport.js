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
// during manual testing — but never the recipient address. The body
// preview is also masked wherever a 6-digit supplier code could appear:
// a live code sitting in terminal scrollback/log aggregation is a bearer
// credential for a negotiation, not meaningfully different from the
// tokens this file already keeps out of print. Set
// PROCUREBOT_DEV_SHOW_CODES=1 displays codes and localhost links in the
// console transport while testing by hand; it defaults off.

import { Resend } from 'resend';

const SIX_DIGIT_CODE = /\b\d{6}\b/g;

function localLink(url) {
  if (!url || !URL.canParse(url)) return '';
  const parsed = new URL(url);
  return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) ? parsed.href : '';
}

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

async function sendViaConsole({ subject, html, devUrl }) {
  // Generated before the log line, not after, so the id printed here is
  // the same one persisted to emailProviderMessageId (services/email/index.js)
  // — a dev can correlate a masked console line back to the DB row
  // without the raw code ever touching the log.
  const providerMessageId = `dev-console-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const showLocalCredentials = process.env.NODE_ENV !== 'production' && process.env.PROCUREBOT_DEV_SHOW_CODES === '1';
  const excerpt = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  const preview = showLocalCredentials ? excerpt : excerpt.replace(SIX_DIGIT_CODE, '******');
  const link = showLocalCredentials ? localLink(devUrl) : '';
  // eslint-disable-next-line no-console
  console.log(`[email:dev-console] id=${providerMessageId} subject="${subject}" preview="${preview}"${link ? ` url=${link}` : ''}`);
  return { providerMessageId, status: 'sent' };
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
