// apps/api/services/auth/tokens.js
//
// One shape for every opaque bearer secret this app issues: buyer
// sessions, email verification, magic links, teammate invites. The raw
// value is a URL-safe base64 string handed to the caller (cookie or
// email link) and NEVER stored; only its SHA-256 hex digest is written
// to the database. A dump of the database does not hand out anyone's
// session or invite — this is the same shape supplier_access_tokens
// already uses for tokenHash/codeHash (docs/DECISION-supplier-access.md).

import { randomBytes, createHash } from 'node:crypto';

const RAW_BYTES = 32; // 256 bits

export function generateOpaqueToken() {
  return randomBytes(RAW_BYTES).toString('base64url');
}

export function hashToken(rawToken) {
  return createHash('sha256').update(rawToken).digest('hex');
}

/** Generates a token and returns both the raw value and its hash together. */
export function issueToken() {
  const raw = generateOpaqueToken();
  return { raw, hash: hashToken(raw) };
}

// Six-digit numeric codes (supplier access) are a distinct shape from the
// opaque tokens above — short enough to type, still hashed at rest. Lives
// here rather than in the supplier-access commit because it's the same
// "generate + hash, never store raw" idiom.
export function issueNumericCode(digits = 6) {
  const max = 10 ** digits;
  const n = randomBytes(4).readUInt32BE(0) % max;
  const raw = String(n).padStart(digits, '0');
  return { raw, hash: hashToken(raw) };
}
