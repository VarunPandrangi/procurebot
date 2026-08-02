// apps/api/services/auth/sessions.js
//
// Buyer session lifecycle. Every function here takes a `tx` (or works
// through withIdentityContext itself) rather than opening its own
// connection — callers are always already inside a transaction from
// db/client.js, and a service that opened a second one while the caller
// holds the first would hold two pooled connections simultaneously. With
// DB_POOL_MAX defaulting to 10, that's how a handful of concurrent
// requests exhausts the pool. See db/client.js and
// middleware/buyerSession.js for the two-transaction shape this implies.

import { eq } from 'drizzle-orm';
import { withIdentityContext } from '../../db/client.js';
import { userSessions } from '../../db/schema.js';
import { issueToken, hashToken } from './tokens.js';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Inserts a new user_sessions row via `tx` and returns the raw token
 * (for the Set-Cookie header) alongside the row. Callers decide the
 * transaction — signup/magic-signup insert this in the same transaction
 * as the org and user, so a failure anywhere rolls everything back
 * together; login uses its own org-scoped transaction, see
 * services/auth/account.js.
 */
export async function issueSessionRow(tx, { userId, activeOrgId, ip, userAgent }) {
  const { raw, hash } = issueToken();
  const [row] = await tx.insert(userSessions).values({
    userId,
    activeOrgId,
    sessionTokenHash: hash,
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    ip: ip || null,
    userAgent: userAgent || null,
  }).returning();
  return { raw, row };
}

/**
 * Revokes a session by its raw cookie value. Used by logout, and by
 * login/magic-consume to enforce session fixation: whatever session the
 * request arrived with is revoked, never reused or promoted, even if the
 * credentials presented alongside it turn out to be valid. `user_sessions`
 * carries no RLS (see db/schema.js), so this goes through
 * withIdentityContext like every other read/write against it.
 */
export async function revokeSessionByRawToken(rawToken) {
  if (!rawToken) return;
  const tokenHash = hashToken(rawToken);
  await withIdentityContext((tx) =>
    tx.update(userSessions).set({ revokedAt: new Date() }).where(eq(userSessions.sessionTokenHash, tokenHash)),
  );
}
