// apps/api/services/invites.js
//
// Teammate invites: create/list/revoke (org-scoped, called via
// req.withOrg like services/org.js) and accept (unauthenticated by
// definition — the token IS the credential — so it spans an identity
// context and an org context the same way login does; see
// middleware/buyerSession.js's comment on why that's two transactions,
// not one).

import { eq, and, isNull } from 'drizzle-orm';
import { withIdentityContext, withOrgContext, lookupOrgInvite } from '../db/client.js';
import { organizations, memberships, users, orgInvites } from '../db/schema.js';
import { AppError, notFound } from '../lib/errors.js';
import { getPlan } from '@procurebot/shared';
import { hashPassword } from './auth/passwords.js';
import { issueToken, hashToken } from './auth/tokens.js';
import { issueSessionRow } from './auth/sessions.js';
import { countSeatsInUse } from './org.js';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function isUniqueViolation(err, constraintName) {
  const pgErr = err?.cause ?? err;
  return pgErr?.code === '23505' && (!constraintName || pgErr?.constraint_name === constraintName);
}

/**
 * Creates an invite inside `tx` (org-scoped). Caller is responsible for
 * the role/verification gates (routes/buyer/org.js) — this only enforces
 * what the database can't: the plan's seat limit, and "not already a
 * member". The one-outstanding-invite-per-email constraint
 * (org_invites_one_outstanding_per_email_idx) is enforced by the
 * database; a collision here means a genuine race, not a bug, so it maps
 * to a 409 rather than a 500.
 */
export async function createInvite(tx, { orgId, email, role, invitedByUserId, planKey }) {
  const [existingMember] = await tx.select({ id: memberships.id })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.orgId, orgId), eq(users.email, email)));
  if (existingMember) {
    throw new AppError('ALREADY_MEMBER', 'That person is already a member of this organization.', 409);
  }

  // Checked before the seat count, not just left to the database's
  // unique index: re-inviting an address that already has an outstanding
  // invite isn't a NEW seat commitment, so it must not be shadowed by a
  // seat-limit rejection that only makes sense for an actually-new
  // invitee. The unique index remains the authority for the concurrent
  // case (two requests racing to invite the same address at once).
  const [existingInvite] = await tx.select({ id: orgInvites.id }).from(orgInvites)
    .where(and(
      eq(orgInvites.orgId, orgId),
      eq(orgInvites.email, email),
      isNull(orgInvites.acceptedAt),
      isNull(orgInvites.revokedAt),
    ));
  if (existingInvite) {
    throw new AppError('INVITE_ALREADY_PENDING', 'An invite is already pending for that address.', 409);
  }

  const seatsInUse = await countSeatsInUse(tx, orgId);
  const plan = getPlan(planKey);
  if (seatsInUse + 1 > plan.seats) {
    throw new AppError('SEAT_LIMIT_REACHED', `Your ${plan.name} plan is limited to ${plan.seats} seats.`, 409);
  }

  const { raw, hash } = issueToken();
  try {
    const [invite] = await tx.insert(orgInvites).values({
      orgId,
      email,
      role,
      tokenHash: hash,
      invitedByUserId,
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    }).returning();
    return { invite, rawToken: raw };
  } catch (err) {
    if (isUniqueViolation(err, 'org_invites_one_outstanding_per_email_idx')) {
      throw new AppError('INVITE_ALREADY_PENDING', 'An invite is already pending for that address.', 409);
    }
    throw err;
  }
}

export async function listInvites(tx, orgId) {
  return tx.select().from(orgInvites)
    .where(and(eq(orgInvites.orgId, orgId), isNull(orgInvites.acceptedAt), isNull(orgInvites.revokedAt)));
}

export async function revokeInvite(tx, orgId, inviteId) {
  const [revoked] = await tx.update(orgInvites)
    .set({ revokedAt: new Date() })
    .where(and(eq(orgInvites.id, inviteId), eq(orgInvites.orgId, orgId), isNull(orgInvites.acceptedAt)))
    .returning();
  if (!revoked) throw notFound('Invite');
  return revoked;
}

/**
 * Inert lookup for the invite landing page — GET, changes nothing, same
 * shape as the supplier access-link GET. Resolves the org name via a
 * scoped read, not the identity-context row alone (org name isn't on
 * org_invites).
 */
export async function getInvitePreview(token) {
  const tokenRow = await lookupOrgInvite(hashToken(token));
  if (!tokenRow || tokenRow.revokedAt || tokenRow.acceptedAt || tokenRow.expiresAt <= new Date()) {
    return null;
  }
  const [org] = await withOrgContext(tokenRow.orgId, (tx) =>
    tx.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, tokenRow.orgId)),
  );
  return { orgName: org?.name ?? null, email: tokenRow.email, role: tokenRow.role };
}

/**
 * Accepting an invite trusts the link the same way a magic link does —
 * possession of it is the proof, no password check for an address that
 * already has an account. An address with no account must set one now
 * (`password` required); the invite's org becomes that user's
 * defaultOrgId, exactly like a fresh signup.
 */
export async function acceptInvite({ token, password }, { ip, userAgent } = {}) {
  const tokenHash = hashToken(token);
  const tokenRow = await lookupOrgInvite(tokenHash);
  if (!tokenRow || tokenRow.revokedAt || tokenRow.acceptedAt || tokenRow.expiresAt <= new Date()) {
    throw new AppError('INVALID_TOKEN', 'This invite is invalid or has expired.', 410);
  }

  let [existingUser] = await withIdentityContext((tx) =>
    tx.select().from(users).where(eq(users.email, tokenRow.email)),
  );

  let userId;
  if (existingUser) {
    userId = existingUser.id;
  } else {
    if (!password) {
      throw new AppError('PASSWORD_REQUIRED', 'Set a password to accept this invite.', 422);
    }
    const passwordHash = await hashPassword(password);
    const [created] = await withIdentityContext((tx) =>
      tx.insert(users).values({
        email: tokenRow.email,
        passwordHash,
        defaultOrgId: tokenRow.orgId,
        emailVerifiedAt: new Date(), // the invite email itself is the proof
      }).returning(),
    );
    userId = created.id;
  }

  const result = await withOrgContext(tokenRow.orgId, async (tx) => {
    // Re-check under the org-scoped transaction: a concurrent accept or
    // revoke between the lookup above and here must not double-apply.
    const [freshInvite] = await tx.select().from(orgInvites).where(eq(orgInvites.id, tokenRow.id));
    if (!freshInvite || freshInvite.acceptedAt || freshInvite.revokedAt) return null;

    const [existingMembership] = await tx.select().from(memberships)
      .where(and(eq(memberships.orgId, tokenRow.orgId), eq(memberships.userId, userId)));
    const membership = existingMembership ?? (await tx.insert(memberships).values({
      orgId: tokenRow.orgId,
      userId,
      role: tokenRow.role,
    }).returning())[0];

    await tx.update(orgInvites)
      .set({ acceptedAt: new Date(), acceptedByUserId: userId })
      .where(eq(orgInvites.id, tokenRow.id));

    const { raw: rawSessionToken } = await issueSessionRow(tx, {
      userId, activeOrgId: tokenRow.orgId, ip, userAgent,
    });

    return { membership, rawSessionToken };
  });

  if (!result) {
    throw new AppError('INVALID_TOKEN', 'This invite is invalid or has expired.', 410);
  }

  return { userId, orgId: tokenRow.orgId, membership: result.membership, rawSessionToken: result.rawSessionToken };
}
