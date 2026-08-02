// apps/api/services/auth/account.js
//
// Signup, login, and magic-link request/consume. The one invariant every
// path here protects: a user row never exists without an organization
// (CLAUDE.md: "A user always has at least one org").
//
// Insert order inside a transaction matters and is easy to get backwards:
// org -> user -> membership -> session. `memberships.userId` is NOT NULL
// with an FK to `users`, so the user must exist before the membership
// does; the org must exist before either, since both carry orgId.

import { eq, and, isNull } from 'drizzle-orm';
import { withIdentityContext, withOrgContext, withNewOrganization } from '../../db/client.js';
import { users, memberships, magicLinkTokens, emailVerificationTokens } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { slugify } from '../../lib/slug.js';
import { hashPassword, verifyPassword, DUMMY_PASSWORD_HASH } from './passwords.js';
import { issueToken, hashToken } from './tokens.js';
import { issueSessionRow } from './sessions.js';

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAGIC_LINK_TTL_MS = 15 * 60 * 1000; // 15 minutes

function isUniqueViolation(err, constraintName) {
  const pgErr = err?.cause ?? err;
  return pgErr?.code === '23505' && (!constraintName || pgErr?.constraint_name === constraintName);
}

/**
 * `{ email, password, companyName }` -> `{ user, org, membership,
 * rawSessionToken, rawVerifyToken }`. One transaction: organization,
 * user, founding membership (owner), session, and an email-verification
 * token are created together or not at all.
 *
 * rawVerifyToken is returned rather than sent — services/email (commit
 * 10) is what actually dispatches it; until that lands this is
 * functionally complete but silent, which is fine pre-launch and is
 * exactly what test/buyer-auth.test.js exercises directly.
 */
export async function signup({ email, password, companyName }, { ip, userAgent } = {}) {
  const passwordHash = await hashPassword(password);
  const slug = slugify(companyName);

  try {
    return await withNewOrganization({ name: companyName, slug }, async (tx, org) => {
      const [user] = await tx.insert(users).values({
        email,
        passwordHash,
        defaultOrgId: org.id,
      }).returning();

      const [membership] = await tx.insert(memberships).values({
        orgId: org.id,
        userId: user.id,
        role: 'owner',
      }).returning();

      const { raw: rawSessionToken } = await issueSessionRow(tx, {
        userId: user.id,
        activeOrgId: org.id,
        ip,
        userAgent,
      });

      const { raw: rawVerifyToken, hash: verifyHash } = issueToken();
      await tx.insert(emailVerificationTokens).values({
        userId: user.id,
        tokenHash: verifyHash,
        expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS),
      });

      return { user, org, membership, rawSessionToken, rawVerifyToken };
    });
  } catch (err) {
    if (isUniqueViolation(err, 'users_email_key')) {
      throw new AppError('EMAIL_TAKEN', 'An account with that email already exists.', 409);
    }
    throw err;
  }
}

/**
 * `{ email, password }` -> `{ user, org, membership, rawSessionToken }`.
 * Constant-shape failure path: a missing user, a null passwordHash
 * (magic-link-only or imported accounts), and a wrong password all
 * produce the identical INVALID_CREDENTIALS response, and argon2 always
 * runs — against DUMMY_PASSWORD_HASH when there's no real hash to check
 * — so a miss doesn't finish measurably faster than a hit.
 */
export async function login({ email, password }, { ip, userAgent } = {}) {
  const [user] = await withIdentityContext((tx) =>
    tx.select().from(users).where(eq(users.email, email)),
  );

  const hashToCheck = user?.passwordHash ?? DUMMY_PASSWORD_HASH;
  const passwordOk = await verifyPassword(hashToCheck, password);

  if (!user || !user.passwordHash || !passwordOk) {
    throw new AppError('INVALID_CREDENTIALS', 'Incorrect email or password.', 401);
  }
  if (!user.defaultOrgId) {
    // Should not happen for any account created through signup/magic-link
    // signup below — both set defaultOrgId in the same transaction as the
    // org. Real for accounts seeded outside the auth flow (import script,
    // test fixtures). Distinct code so it doesn't read as a bad password.
    throw new AppError('ACCOUNT_NO_ORG', 'Your account is not linked to an organization.', 500);
  }

  const result = await withOrgContext(user.defaultOrgId, async (tx) => {
    const [membership] = await tx.select().from(memberships)
      .where(and(eq(memberships.orgId, user.defaultOrgId), eq(memberships.userId, user.id)));
    if (!membership) return null;
    const { raw: rawSessionToken } = await issueSessionRow(tx, {
      userId: user.id,
      activeOrgId: user.defaultOrgId,
      ip,
      userAgent,
    });
    return { membership, rawSessionToken };
  });

  if (!result) {
    throw new AppError('ACCOUNT_NO_ORG', 'Your account is not linked to an organization.', 500);
  }

  await withIdentityContext((tx) =>
    tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id)),
  );

  return {
    user,
    org: { id: user.defaultOrgId },
    membership: result.membership,
    rawSessionToken: result.rawSessionToken,
  };
}

/**
 * `{ email }` -> `{ rawToken, expiresAt }`, always — never reveals
 * whether the address has an account (CLAUDE.md-adjacent: no user
 * enumeration). The route responds 202 regardless of what this returns;
 * only the email that actually gets sent (commit 10) differs by whether
 * an account exists, and that decision is made by the sender, not by
 * this function's return value being visible to the caller.
 */
export async function requestMagicLink({ email }, { ip } = {}) {
  const { raw, hash } = issueToken();
  const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_MS);
  await withIdentityContext((tx) =>
    tx.insert(magicLinkTokens).values({
      email,
      tokenHash: hash,
      expiresAt,
      requestIp: ip || null,
    }),
  );
  return { rawToken: raw, expiresAt };
}

/**
 * `{ token, companyName? }` -> same shape as signup/login.
 *
 * A known email logs in, exactly like `login` minus the password check —
 * same org-resolution and session-issuance path. An unknown email
 * signs up, and `companyName` is required for exactly the same reason
 * it's required on the password path: a user must never exist without
 * an organization, and this table is keyed on email specifically so that
 * "does this address already have an account" can be answered before
 * anything is created (see db/schema.js's comment on magic_link_tokens).
 */
export async function consumeMagicLink({ token, companyName }, { ip, userAgent } = {}) {
  const tokenHash = hashToken(token);

  const [tokenRow] = await withIdentityContext((tx) =>
    tx.select().from(magicLinkTokens).where(eq(magicLinkTokens.tokenHash, tokenHash)),
  );

  if (!tokenRow || tokenRow.consumedAt || tokenRow.expiresAt <= new Date()) {
    throw new AppError('INVALID_TOKEN', 'This link is invalid or has expired.', 410);
  }

  const consumed = await withIdentityContext((tx) =>
    tx.update(magicLinkTokens)
      .set({ consumedAt: new Date() })
      .where(and(eq(magicLinkTokens.id, tokenRow.id), isNull(magicLinkTokens.consumedAt)))
      .returning(),
  );
  if (consumed.length === 0) {
    // Raced with another consumption of the same single-use token.
    throw new AppError('INVALID_TOKEN', 'This link is invalid or has expired.', 410);
  }

  const [existingUser] = await withIdentityContext((tx) =>
    tx.select().from(users).where(eq(users.email, tokenRow.email)),
  );

  if (existingUser) {
    if (!existingUser.defaultOrgId) {
      throw new AppError('ACCOUNT_NO_ORG', 'Your account is not linked to an organization.', 500);
    }
    const result = await withOrgContext(existingUser.defaultOrgId, async (tx) => {
      const [membership] = await tx.select().from(memberships)
        .where(and(eq(memberships.orgId, existingUser.defaultOrgId), eq(memberships.userId, existingUser.id)));
      if (!membership) return null;
      const { raw: rawSessionToken } = await issueSessionRow(tx, {
        userId: existingUser.id,
        activeOrgId: existingUser.defaultOrgId,
        ip,
        userAgent,
      });
      return { membership, rawSessionToken };
    });
    if (!result) {
      throw new AppError('ACCOUNT_NO_ORG', 'Your account is not linked to an organization.', 500);
    }
    await withIdentityContext((tx) =>
      tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, existingUser.id)),
    );
    return {
      user: existingUser,
      org: { id: existingUser.defaultOrgId },
      membership: result.membership,
      rawSessionToken: result.rawSessionToken,
    };
  }

  // Unknown email: signup, passwordless. A magic link proves control of
  // the inbox; email verification is set immediately for this path since
  // that proof already happened, unlike the password path.
  if (!companyName) {
    throw new AppError('COMPANY_NAME_REQUIRED', 'Company name is required to create an account.', 422);
  }
  const slug = slugify(companyName);
  return withNewOrganization({ name: companyName, slug }, async (tx, org) => {
    const [user] = await tx.insert(users).values({
      email: tokenRow.email,
      defaultOrgId: org.id,
      emailVerifiedAt: new Date(),
    }).returning();
    const [membership] = await tx.insert(memberships).values({
      orgId: org.id,
      userId: user.id,
      role: 'owner',
    }).returning();
    const { raw: rawSessionToken } = await issueSessionRow(tx, {
      userId: user.id,
      activeOrgId: org.id,
      ip,
      userAgent,
    });
    return { user, org, membership, rawSessionToken };
  });
}
