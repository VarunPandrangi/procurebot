// apps/api/lib/svix.js
//
// Resend signs webhook deliveries using the Svix scheme (documented,
// stable, provider-agnostic format: HMAC-SHA256 over
// "<svix-id>.<svix-timestamp>.<raw body>", secret prefixed "whsec_" and
// base64-encoded after that prefix, signature header holding one or more
// space-separated "v1,<base64-signature>" candidates). Hand-rolled here
// rather than adding the `svix` package — CLAUDE.md says ask before a
// new dependency, and this is the same category of decision as
// lib/cors.js: a small, stable, well-documented protocol that doesn't
// need a library to implement correctly.

import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 5 * 60; // reject replays of a signature older than 5 minutes

function computeSignature({ id, timestamp, payload, secret }) {
  const secretBytes = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signedContent = `${id}.${timestamp}.${payload}`;
  return createHmac('sha256', secretBytes).update(signedContent).digest('base64');
}

/**
 * `payload` must be the RAW request body string/Buffer — verifying
 * against a re-serialized JSON object will not match, since re-encoding
 * is not guaranteed to produce byte-identical output. Returns `false` for
 * any missing input, an out-of-tolerance timestamp, or no matching
 * candidate — never throws, since a webhook endpoint should answer
 * "not verified" for anything it can't positively verify.
 */
export function verifySvixSignature({ id, timestamp, signatureHeader, payload, secret }) {
  if (!id || !timestamp || !signatureHeader || !secret) return false;

  const timestampSeconds = Number(timestamp);
  if (!Number.isFinite(timestampSeconds)) return false;
  const nowSeconds = Date.now() / 1000;
  if (Math.abs(nowSeconds - timestampSeconds) > TOLERANCE_SECONDS) return false;

  const expected = computeSignature({ id, timestamp, payload: payload.toString('utf8'), secret });
  const expectedBuf = Buffer.from(expected, 'base64');

  for (const candidate of signatureHeader.split(' ')) {
    const [version, sig] = candidate.split(',');
    if (version !== 'v1' || !sig) continue;
    let candidateBuf;
    try {
      candidateBuf = Buffer.from(sig, 'base64');
    } catch {
      continue;
    }
    if (candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}
