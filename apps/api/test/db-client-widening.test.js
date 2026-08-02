// apps/api/test/db-client-widening.test.js
//
// Exercises the narrow widening added to db/client.js alongside
// drizzle/0003_auth_lookup_policies.sql: `withIdentityContext` and the
// four `lookup*` functions. These exist because several real flows (login
// by email, resuming a session, a clicked supplier link, an accepted
// invite, the Resend webhook) must resolve an org from a secret before
// they have an org_id to scope by — see db/client.js's file header for
// the full reasoning.
//
// Two things this suite has to prove, matching what the header claims:
//   1. `withIdentityContext` is fail-closed on tenant-scoped tables by
//      construction, not by caller discipline — a `negotiations` select
//      through it returns zero rows even when matching rows exist.
//   2. Each `lookup*` function finds exactly the row identified by its
//      exact secret, and nothing else — a wrong or absent secret finds
//      nothing, and the row's `orgId` is the real one, ready to hand to
//      `withOrgContext`.
//
// Requires the same real Postgres instance as test/tenant-isolation.test.js
// (DATABASE_URL to seed a user directly, APP_DATABASE_URL for
// everything else). No cleanup/teardown, for the same reason that file
// has none — disposable test database only.

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import { randomUUID, createHash } from 'node:crypto';
import {
  withOrgContext,
  withNewOrganization,
  withIdentityContext,
  lookupSupplierAccessToken,
  lookupSupplierSession,
  lookupOrgInvite,
  lookupEmailTarget,
  closeDb,
} from '../db/client.js';
import {
  memberships,
  negotiations,
  negotiationBatches,
  supplierContacts,
  supplierAccessTokens,
  supplierSessions,
  orgInvites,
} from '../db/schema.js';
import { eq } from 'drizzle-orm';

let sharedUserId;

beforeAll(async () => {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set (owner role — see .env.example).');
  }
  const admin = postgres(process.env.DATABASE_URL, { max: 1 });
  sharedUserId = randomUUID();
  await admin`
    INSERT INTO users (id, email) VALUES (${sharedUserId}, ${'test-widening-' + sharedUserId + '@example.invalid'})
    ON CONFLICT (id) DO NOTHING
  `;
  await admin.end();
});

afterAll(async () => {
  await closeDb();
});

function hash(raw) {
  return createHash('sha256').update(raw).digest('hex');
}

async function createOrgWithMembership(name) {
  const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID().slice(0, 8)}`;
  return withNewOrganization({ name, slug }, async (db, org) => {
    await db.insert(memberships).values({ orgId: org.id, userId: sharedUserId, role: 'owner' });
    return org;
  });
}

async function createNegotiationWithSupplier(db, orgId) {
  const [batch] = await db.insert(negotiationBatches)
    .values({ orgId, createdByUserId: sharedUserId, name: 'Widening test batch' })
    .returning();
  const [supplier] = await db.insert(supplierContacts)
    .values({ orgId, companyName: 'Widening Test Supplier', email: `supplier-${randomUUID().slice(0, 8)}@example.invalid` })
    .returning();
  const [negotiation] = await db.insert(negotiations)
    .values({
      orgId,
      batchId: batch.id,
      createdByUserId: sharedUserId,
      supplierContactId: supplier.id,
      name: 'Widening test negotiation',
      itemName: 'Widget',
      currency: 'INR',
      deadlineAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      plannedRounds: 10,
    })
    .returning();
  return { negotiation, supplier };
}

describe('withIdentityContext', () => {
  test('a negotiations select returns zero rows even when a matching row exists, with no error', async () => {
    const org = await createOrgWithMembership('IdentityCtxOrg');
    const { negotiation } = await withOrgContext(org.id, (db) => createNegotiationWithSupplier(db, org.id));

    const seenWithoutIdentity = await withIdentityContext((tx) =>
      tx.select().from(negotiations).where(eq(negotiations.id, negotiation.id)),
    );
    expect(seenWithoutIdentity).toHaveLength(0);

    // Confirm it isn't accidentally empty for some unrelated reason — the
    // same row IS visible through the correctly-scoped path.
    const seenWithOrgContext = await withOrgContext(org.id, (db) =>
      db.select().from(negotiations).where(eq(negotiations.id, negotiation.id)),
    );
    expect(seenWithOrgContext).toHaveLength(1);
  });

  test('a users select works — users carries no RLS and must be readable pre-org-context', async () => {
    const { users } = await import('../db/schema.js');
    const seeded = await withIdentityContext((tx) =>
      tx.select().from(users).where(eq(users.id, sharedUserId)),
    );
    expect(seeded).toHaveLength(1);
    expect(seeded[0].id).toBe(sharedUserId);
  });
});

describe('lookupSupplierAccessToken', () => {
  test('finds the row by exact token hash, with the real orgId, and nothing by a wrong hash', async () => {
    const org = await createOrgWithMembership('LookupTokenOrg');
    const tokenHash = hash(`token-${randomUUID()}`);
    const codeHash = hash('123456');

    const { negotiation, supplier } = await withOrgContext(org.id, async (db) => {
      const created = await createNegotiationWithSupplier(db, org.id);
      await db.insert(supplierAccessTokens).values({
        orgId: org.id,
        negotiationId: created.negotiation.id,
        supplierContactId: created.supplier.id,
        tokenHash,
        tokenExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        codeHash,
        codeExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      });
      return created;
    });

    const found = await lookupSupplierAccessToken(tokenHash);
    expect(found).not.toBeNull();
    expect(found.orgId).toBe(org.id);
    expect(found.negotiationId).toBe(negotiation.id);
    expect(found.supplierContactId).toBe(supplier.id);
    expect(found.codeHash).toBe(codeHash);

    const notFound = await lookupSupplierAccessToken(hash('some-other-token'));
    expect(notFound).toBeNull();

    const nullForEmpty = await lookupSupplierAccessToken('');
    expect(nullForEmpty).toBeNull();
  });
});

describe('lookupSupplierSession', () => {
  test('finds a session row by exact session token hash', async () => {
    const org = await createOrgWithMembership('LookupSessionOrg');
    const tokenHash = hash(`token-${randomUUID()}`);
    const sessionTokenHash = hash(`session-${randomUUID()}`);

    const sessionId = await withOrgContext(org.id, async (db) => {
      const { negotiation, supplier } = await createNegotiationWithSupplier(db, org.id);
      const [accessToken] = await db.insert(supplierAccessTokens).values({
        orgId: org.id,
        negotiationId: negotiation.id,
        supplierContactId: supplier.id,
        tokenHash,
        tokenExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        codeHash: hash('654321'),
        codeExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      }).returning();
      const [session] = await db.insert(supplierSessions).values({
        orgId: org.id,
        negotiationId: negotiation.id,
        supplierContactId: supplier.id,
        accessTokenId: accessToken.id,
        sessionTokenHash,
        expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      }).returning();
      return session.id;
    });

    const found = await lookupSupplierSession(sessionTokenHash);
    expect(found).not.toBeNull();
    expect(found.id).toBe(sessionId);
    expect(found.orgId).toBe(org.id);

    const notFound = await lookupSupplierSession(hash('wrong-session-token'));
    expect(notFound).toBeNull();
  });
});

describe('lookupOrgInvite', () => {
  test('finds an invite by exact token hash', async () => {
    const org = await createOrgWithMembership('LookupInviteOrg');
    const tokenHash = hash(`invite-${randomUUID()}`);

    await withOrgContext(org.id, (db) =>
      db.insert(orgInvites).values({
        orgId: org.id,
        email: 'invitee@example.invalid',
        role: 'member',
        tokenHash,
        invitedByUserId: sharedUserId,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      }),
    );

    const found = await lookupOrgInvite(tokenHash);
    expect(found).not.toBeNull();
    expect(found.orgId).toBe(org.id);
    expect(found.email).toBe('invitee@example.invalid');

    const notFound = await lookupOrgInvite(hash('wrong-invite-token'));
    expect(notFound).toBeNull();
  });
});

describe('lookupEmailTarget', () => {
  test('matches a supplier_access_tokens row by provider message id', async () => {
    const org = await createOrgWithMembership('LookupEmailSupplierOrg');
    const providerMessageId = `resend-${randomUUID()}`;

    await withOrgContext(org.id, async (db) => {
      const { negotiation, supplier } = await createNegotiationWithSupplier(db, org.id);
      await db.insert(supplierAccessTokens).values({
        orgId: org.id,
        negotiationId: negotiation.id,
        supplierContactId: supplier.id,
        tokenHash: hash(`token-${randomUUID()}`),
        tokenExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        codeHash: hash('111111'),
        codeExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
        emailProviderMessageId: providerMessageId,
      });
    });

    const found = await lookupEmailTarget(providerMessageId);
    expect(found).not.toBeNull();
    expect(found.table).toBe('supplier_access_tokens');
    expect(found.row.orgId).toBe(org.id);
  });

  test('matches an org_invites row by provider message id when no supplier token matches', async () => {
    const org = await createOrgWithMembership('LookupEmailInviteOrg');
    const providerMessageId = `resend-${randomUUID()}`;

    await withOrgContext(org.id, (db) =>
      db.insert(orgInvites).values({
        orgId: org.id,
        email: 'invitee2@example.invalid',
        tokenHash: hash(`invite-${randomUUID()}`),
        invitedByUserId: sharedUserId,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        emailProviderMessageId: providerMessageId,
      }),
    );

    const found = await lookupEmailTarget(providerMessageId);
    expect(found).not.toBeNull();
    expect(found.table).toBe('org_invites');
    expect(found.row.orgId).toBe(org.id);
  });

  test('returns null for an unknown provider message id', async () => {
    const found = await lookupEmailTarget(`resend-unknown-${randomUUID()}`);
    expect(found).toBeNull();
  });
});
