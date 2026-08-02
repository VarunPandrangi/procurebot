// apps/api/services/auth/verification.js
//
// Deferred email verification (docs/DESIGN-PRINCIPLES.md: "Verify email
// later — after first value, not before it"). Neither function here
// blocks anything by itself; packages/shared/plans.js's
// requiresEmailVerificationToSend/ToInvite flags are what routes check
// before letting an unverified user invite a teammate or send a real
// negotiation (commit 5 and the negotiation-engine work respectively).

import { eq } from 'drizzle-orm';
import { withIdentityContext } from '../../db/client.js';
import { users, emailVerificationTokens } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { issueToken, hashToken } from './tokens.js';

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** Issues a fresh verification token for an already-authenticated user. */
export async function resendEmailVerification(userId) {
  const [user] = await withIdentityContext((tx) =>
    tx.select().from(users).where(eq(users.id, userId)),
  );
  if (!user) throw new AppError('NOT_FOUND', 'Account not found.', 404);
  if (user.emailVerifiedAt) {
    return { alreadyVerified: true };
  }
  const { raw, hash } = issueToken();
  await withIdentityContext((tx) =>
    tx.insert(emailVerificationTokens).values({
      userId,
      tokenHash: hash,
      expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS),
    }),
  );
  return { alreadyVerified: false, rawToken: raw, email: user.email };
}

/** Consumes a verification token and marks the owning user verified. */
export async function confirmEmailVerification(token) {
  const tokenHash = hashToken(token);
  const [tokenRow] = await withIdentityContext((tx) =>
    tx.select().from(emailVerificationTokens).where(eq(emailVerificationTokens.tokenHash, tokenHash)),
  );

  if (!tokenRow || tokenRow.consumedAt || tokenRow.expiresAt <= new Date()) {
    throw new AppError('INVALID_TOKEN', 'This verification link is invalid or has expired.', 410);
  }

  await withIdentityContext(async (tx) => {
    await tx.update(emailVerificationTokens)
      .set({ consumedAt: new Date() })
      .where(eq(emailVerificationTokens.id, tokenRow.id));
    await tx.update(users)
      .set({ emailVerifiedAt: new Date() })
      .where(eq(users.id, tokenRow.userId));
  });

  return { userId: tokenRow.userId };
}
