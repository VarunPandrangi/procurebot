// apps/api/lib/webUrls.js
//
// Every link this app puts in an email, built in one place so the web
// app's routing shape only has to be known here. WEB_ORIGIN is the same
// env var lib/cors.js already reads.

const WEB_ORIGIN = process.env.WEB_ORIGIN || 'http://localhost:5173';

export function buildVerifyEmailUrl(rawToken) {
  return `${WEB_ORIGIN}/verify-email?token=${encodeURIComponent(rawToken)}`;
}

export function buildMagicLinkUrl(rawToken) {
  return `${WEB_ORIGIN}/login/magic?token=${encodeURIComponent(rawToken)}`;
}

export function buildInviteUrl(rawToken) {
  return `${WEB_ORIGIN}/invites/${encodeURIComponent(rawToken)}`;
}

export function buildSupplierAccessUrl(rawToken) {
  return `${WEB_ORIGIN}/s/${encodeURIComponent(rawToken)}`;
}
