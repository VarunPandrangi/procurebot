// apps/api/services/org.js
//
// Org info and teammate management. Every function takes a `tx` — these
// are called from inside `req.withOrg(...)`, never open a transaction of
// their own. See middleware/buyerSession.js on why nesting withOrgContext
// calls is a pool-exhaustion bug, not just a style nit.

import { eq, and, count, isNull, gt } from 'drizzle-orm';
import { organizations, memberships, users, orgInvites } from '../db/schema.js';
import { serializePlan } from '@procurebot/shared';
import { AppError, notFound } from '../lib/errors.js';

export async function getOrgSummary(tx, orgId) {
  const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId));
  if (!org) throw notFound('Organization');
  const [{ value: memberCount }] = await tx.select({ value: count() }).from(memberships)
    .where(eq(memberships.orgId, orgId));
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    plan: serializePlan(org.planKey),
    memberCount,
  };
}

export async function listMembers(tx, orgId) {
  return tx.select({
    membershipId: memberships.id,
    userId: users.id,
    email: users.email,
    role: memberships.role,
    acceptedAt: memberships.acceptedAt,
    createdAt: memberships.createdAt,
  })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.orgId, orgId));
}

async function ownerCount(tx, orgId) {
  const [{ value }] = await tx.select({ value: count() }).from(memberships)
    .where(and(eq(memberships.orgId, orgId), eq(memberships.role, 'owner')));
  return value;
}

/** Guards against stranding an org with zero owners. */
export async function updateMemberRole(tx, orgId, membershipId, newRole) {
  const [membership] = await tx.select().from(memberships)
    .where(and(eq(memberships.id, membershipId), eq(memberships.orgId, orgId)));
  if (!membership) throw notFound('Member');

  if (membership.role === 'owner' && newRole !== 'owner') {
    const owners = await ownerCount(tx, orgId);
    if (owners <= 1) {
      throw new AppError('LAST_OWNER', 'An organization must have at least one owner.', 409);
    }
  }

  const [updated] = await tx.update(memberships).set({ role: newRole })
    .where(and(eq(memberships.id, membershipId), eq(memberships.orgId, orgId)))
    .returning();
  if (!updated) throw notFound('Member');
  return updated;
}

/** Same last-owner guard as updateMemberRole, applied to removal. */
export async function removeMember(tx, orgId, membershipId) {
  const [membership] = await tx.select().from(memberships)
    .where(and(eq(memberships.id, membershipId), eq(memberships.orgId, orgId)));
  if (!membership) throw notFound('Member');

  if (membership.role === 'owner') {
    const owners = await ownerCount(tx, orgId);
    if (owners <= 1) {
      throw new AppError('LAST_OWNER', 'An organization must have at least one owner.', 409);
    }
  }

  const deleted = await tx.delete(memberships)
    .where(and(eq(memberships.id, membershipId), eq(memberships.orgId, orgId)))
    .returning();
  if (deleted.length === 0) throw notFound('Member');
  return deleted[0];
}

/**
 * Seats consumed = accepted memberships + outstanding (not accepted, not
 * revoked, not expired) invites. An org that could invite unlimited
 * people and only trip the seat limit at acceptance has no real limit —
 * see packages/shared/plans.js's comment on wouldExceedSeats.
 */
export async function countSeatsInUse(tx, orgId) {
  const [{ value: memberCount }] = await tx.select({ value: count() }).from(memberships)
    .where(eq(memberships.orgId, orgId));
  const [{ value: pendingInviteCount }] = await tx.select({ value: count() }).from(orgInvites)
    .where(and(
      eq(orgInvites.orgId, orgId),
      isNull(orgInvites.acceptedAt),
      isNull(orgInvites.revokedAt),
      gt(orgInvites.expiresAt, new Date()),
    ));
  return memberCount + pendingInviteCount;
}
