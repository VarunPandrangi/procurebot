// apps/api/test/tenant-isolation.test.js
//
// Requires a real Postgres instance with both migrations applied,
// reachable via .env's DATABASE_URL (owner role, used only to seed a test
// user directly) and APP_DATABASE_URL (procurebot_app, used for
// everything else via db/client.js — see that file's header for why).
//
// This suite exists to satisfy .claude/rules/tenant-isolation.md's rule:
// "When you add a route that reads or writes tenant data, add a test
// proving a user in org A gets 404 for org B's record. That test is not
// optional." There are no routes yet, so these tests exercise the layer
// underneath where routes will sit — db/client.js and the RLS policies in
// drizzle/0001_row_level_security.sql — proving the backstop holds before
// any route code exists to (correctly or incorrectly) add the primary
// org_id WHERE-clause filter on top of it.
//
// Three things are tested, matching what was asked for:
//   1. Tenant isolation — org A cannot read, update, or delete org B's
//      negotiation, including when a query is deliberately built WITHOUT
//      an org_id filter (proving RLS, not just correct app code, blocks
//      it).
//   2. Pooled-connection context leak — many interleaved withOrgContext
//      calls for two different orgs, run concurrently against the shared
//      connection pool, never see each other's data. This is the
//      automated version of the manual finding recorded in
//      drizzle/0001_row_level_security.sql: a custom GUC left touched-
//      then-cleared on a reused connection settles to empty string, not
//      NULL, which is exactly the case this test would catch if the
//      NULLIF fix in that migration were ever reverted.
//   3. Composite FK divergence — a negotiation_issues row whose org_id
//      does not match its negotiation's actual org_id is rejected by the
//      database, not by application code.
//
// No cleanup/teardown: written to run against a disposable test database
// (see apps/api/.env, which points at a throwaway Docker container this
// project's own verification used). Do not point APP_DATABASE_URL at a
// database whose data you want to keep.

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { withOrgContext, withNewOrganization, closeDb } from '../db/client.js';
import {
  organizations,
  memberships,
  negotiations,
  negotiationBatches,
  supplierContacts,
  negotiationIssues,
  messages,
} from '../db/schema.js';
import { eq, sql as sqlTag } from 'drizzle-orm';

let sharedUserId;

beforeAll(async () => {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set (owner role, needed to seed a test user directly — see .env.example).');
  }
  // Seeding the user directly via the owner connection because `users` has
  // no RLS (by design — see drizzle/0001_row_level_security.sql) and no
  // app-level signup flow exists yet to create one through.
  const admin = postgres(process.env.DATABASE_URL, { max: 1 });
  sharedUserId = randomUUID();
  await admin`
    INSERT INTO users (id, email) VALUES (${sharedUserId}, ${'test-' + sharedUserId + '@example.invalid'})
    ON CONFLICT (id) DO NOTHING
  `;
  await admin.end();
});

afterAll(async () => {
  await closeDb();
});

async function createOrgWithMembership(name) {
  const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID().slice(0, 8)}`;
  return withNewOrganization({ name, slug }, async (db, org) => {
    await db.insert(memberships).values({ orgId: org.id, userId: sharedUserId, role: 'owner' });
    return org;
  });
}

async function createNegotiation(db, orgId, { name = 'Test negotiation' } = {}) {
  const [batch] = await db.insert(negotiationBatches)
    .values({ orgId, createdByUserId: sharedUserId, name: `${name} batch` })
    .returning();
  const [supplier] = await db.insert(supplierContacts)
    .values({ orgId, companyName: 'Test Supplier', email: `supplier-${randomUUID().slice(0, 8)}@example.invalid` })
    .returning();
  const [negotiation] = await db.insert(negotiations)
    .values({
      orgId,
      batchId: batch.id,
      createdByUserId: sharedUserId,
      supplierContactId: supplier.id,
      name,
      itemName: 'Widget',
      currency: 'INR',
      deadlineAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      plannedRounds: 10,
    })
    .returning();
  return { negotiation, supplier, batch };
}

describe('tenant isolation', () => {
  test('a negotiation created under org A is invisible under org B context, via correctly-scoped app code', async () => {
    const orgA = await createOrgWithMembership('IsoOrgA');
    const orgB = await createOrgWithMembership('IsoOrgB');

    const { negotiation } = await withOrgContext(orgA.id, (db) => createNegotiation(db, orgA.id));

    const seenByOrgB = await withOrgContext(orgB.id, (db) =>
      db.select().from(negotiations).where(eq(negotiations.id, negotiation.id)),
    );
    expect(seenByOrgB).toHaveLength(0);

    const seenByOrgA = await withOrgContext(orgA.id, (db) =>
      db.select().from(negotiations).where(eq(negotiations.id, negotiation.id)),
    );
    expect(seenByOrgA).toHaveLength(1);
    expect(seenByOrgA[0].id).toBe(negotiation.id);
  });

  test('RLS blocks org B from reading org A\'s negotiation even via a query with NO org_id filter at all', async () => {
    // This is the case .claude/rules/tenant-isolation.md calls out
    // explicitly: "Fetch-then-check is not isolation... a second
    // developer will delete the `if`." Simulating that deleted filter
    // directly — a raw, completely unscoped SELECT run through org B's
    // transaction — to prove the database itself refuses the row, not
    // just correctly-written application code.
    const orgA = await createOrgWithMembership('UnfilteredOrgA');
    const orgB = await createOrgWithMembership('UnfilteredOrgB');

    const { negotiation } = await withOrgContext(orgA.id, (db) => createNegotiation(db, orgA.id));

    const rows = await withOrgContext(orgB.id, (db) =>
      db.execute(sqlTag`select id from negotiations where id = ${negotiation.id}`),
    );
    expect(rows.length).toBe(0);

    const countAll = await withOrgContext(orgB.id, (db) =>
      db.execute(sqlTag`select count(*)::int as n from negotiations`),
    );
    // Org B has its own negotiations from other tests in this file, but
    // must never see org A's — this asserts on absence, not on an exact
    // total, since test order/parallelism affects how many org-B rows
    // exist by this point.
    const idsVisible = await withOrgContext(orgB.id, (db) => db.select({ id: negotiations.id }).from(negotiations));
    expect(idsVisible.some((r) => r.id === negotiation.id)).toBe(false);
    expect(countAll[0].n).toBe(idsVisible.length);
  });

  test('org B cannot UPDATE or DELETE org A\'s negotiation by id, even without an org_id filter', async () => {
    const orgA = await createOrgWithMembership('WriteBlockOrgA');
    const orgB = await createOrgWithMembership('WriteBlockOrgB');

    const { negotiation } = await withOrgContext(orgA.id, (db) => createNegotiation(db, orgA.id));

    const updateResult = await withOrgContext(orgB.id, (db) =>
      db.update(negotiations).set({ name: 'tampered' }).where(eq(negotiations.id, negotiation.id)).returning(),
    );
    expect(updateResult).toHaveLength(0);

    const deleteResult = await withOrgContext(orgB.id, (db) =>
      db.delete(negotiations).where(eq(negotiations.id, negotiation.id)).returning(),
    );
    expect(deleteResult).toHaveLength(0);

    // Confirm org A's row is untouched.
    const stillThere = await withOrgContext(orgA.id, (db) =>
      db.select().from(negotiations).where(eq(negotiations.id, negotiation.id)),
    );
    expect(stillThere).toHaveLength(1);
    expect(stillThere[0].name).toBe('Test negotiation');
  });

  test('org B cannot INSERT a row that claims org_id = org A', async () => {
    const orgA = await createOrgWithMembership('CrossInsertOrgA');
    const orgB = await createOrgWithMembership('CrossInsertOrgB');

    await expect(
      withOrgContext(orgB.id, (db) =>
        db.insert(negotiationBatches).values({
          orgId: orgA.id,
          createdByUserId: sharedUserId,
          name: 'Smuggled batch',
        }),
      ),
    ).rejects.toThrow();
  });
});

describe('pooled connection context leak', () => {
  test('many interleaved withOrgContext calls across two orgs never cross-contaminate, under concurrency', async () => {
    const orgA = await createOrgWithMembership('PoolOrgA');
    const orgB = await createOrgWithMembership('PoolOrgB');

    const { negotiation: negA } = await withOrgContext(orgA.id, (db) => createNegotiation(db, orgA.id, { name: 'Org A pool negotiation' }));
    const { negotiation: negB } = await withOrgContext(orgB.id, (db) => createNegotiation(db, orgB.id, { name: 'Org B pool negotiation' }));

    // Fire a burst of alternating, concurrent transactions against a
    // small pool (DB_POOL_MAX defaults to 10 in db/client.js) so
    // postgres.js is forced to reuse physical connections across
    // different orgs' transactions within this single burst — the exact
    // condition under which a stale, touched-then-cleared app.org_id GUC
    // would leak or misbehave if the NULLIF fix in
    // drizzle/0001_row_level_security.sql were reverted.
    const rounds = 40;
    const results = await Promise.all(
      Array.from({ length: rounds }, (_, i) => {
        const org = i % 2 === 0 ? orgA : orgB;
        const expectedNegotiationId = i % 2 === 0 ? negA.id : negB.id;
        const otherNegotiationId = i % 2 === 0 ? negB.id : negA.id;
        return withOrgContext(org.id, async (db) => {
          const mine = await db.select().from(negotiations).where(eq(negotiations.id, expectedNegotiationId));
          const theirs = await db.select().from(negotiations).where(eq(negotiations.id, otherNegotiationId));
          return { i, org: org.id, mineCount: mine.length, theirsCount: theirs.length };
        });
      }),
    );

    for (const r of results) {
      expect(r.mineCount, `round ${r.i}, org ${r.org} should see its own negotiation`).toBe(1);
      expect(r.theirsCount, `round ${r.i}, org ${r.org} must NOT see the other org's negotiation`).toBe(0);
    }
  });

  test('a transaction that never sets org context sees zero rows, not an error, even after prior transactions on the pool have set it', async () => {
    // withOrgContext is the only exported way to get a query handle, so
    // this test approximates "forgot to scope" by scoping to a
    // freshly-generated org id that was never used to create anything —
    // equivalent, from RLS's point of view, to no context being set,
    // without needing an unexported escape hatch into client.js's
    // internals.
    const orgA = await createOrgWithMembership('NeverSetOrgA');
    await withOrgContext(orgA.id, (db) => createNegotiation(db, orgA.id));

    const neverUsedOrgId = randomUUID();
    const rows = await withOrgContext(neverUsedOrgId, (db) => db.select().from(negotiations));
    expect(rows).toHaveLength(0);
  });
});

describe('composite (id, org_id) foreign key integrity', () => {
  test('a negotiation_issues row whose org_id diverges from its negotiation\'s real org_id is rejected by the database', async () => {
    const orgA = await createOrgWithMembership('FkDivergeOrgA');
    const orgB = await createOrgWithMembership('FkDivergeOrgB');

    const { negotiation: negB } = await withOrgContext(orgB.id, (db) => createNegotiation(db, orgB.id));

    // Attempt, scoped to org A, to attach an issue to org B's negotiation
    // while claiming org_id = org A. The composite FK
    // (negotiation_id, org_id) -> negotiations(id, org_id) has no row to
    // match against — org B's negotiation only satisfies (negB.id, orgB.id)
    // — so this must fail at the database level regardless of what RLS
    // alone would have allowed.
    await expect(
      withOrgContext(orgA.id, (db) =>
        db.insert(negotiationIssues).values({
          orgId: orgA.id,
          negotiationId: negB.id,
          issueKey: 'unit_price',
          valueKind: 'money',
          direction: 'lower_is_better',
          currency: 'INR',
          valueScale: 2,
          targetValue: 100,
          walkAwayValue: 200,
          weightBp: 5000,
          concessionBudget: 1000,
        }),
      ),
    ).rejects.toThrow();
  });

  test('a negotiation_issues row with matching org_id on both sides is accepted', async () => {
    const orgA = await createOrgWithMembership('FkMatchOrgA');
    const { negotiation } = await withOrgContext(orgA.id, (db) => createNegotiation(db, orgA.id));

    const [issue] = await withOrgContext(orgA.id, (db) =>
      db.insert(negotiationIssues).values({
        orgId: orgA.id,
        negotiationId: negotiation.id,
        issueKey: 'unit_price',
        valueKind: 'money',
        direction: 'lower_is_better',
        currency: 'INR',
        valueScale: 2,
        targetValue: 100,
        walkAwayValue: 200,
        weightBp: 5000,
        concessionBudget: 1000,
      }).returning(),
    );
    expect(issue.id).toBeTruthy();
  });

  test('the negotiation_issues immutability trigger rejects modifying a retired (is_current = false) row', async () => {
    const orgA = await createOrgWithMembership('ImmutableOrgA');
    const { negotiation } = await withOrgContext(orgA.id, (db) => createNegotiation(db, orgA.id));

    const issueId = await withOrgContext(orgA.id, async (db) => {
      const [issue] = await db.insert(negotiationIssues).values({
        orgId: orgA.id,
        negotiationId: negotiation.id,
        issueKey: 'unit_price',
        valueKind: 'money',
        direction: 'lower_is_better',
        currency: 'INR',
        valueScale: 2,
        targetValue: 100,
        walkAwayValue: 200,
        weightBp: 5000,
        concessionBudget: 1000,
      }).returning();
      await db.update(negotiationIssues).set({ isCurrent: false }).where(eq(negotiationIssues.id, issue.id));
      return issue.id;
    });

    // Drizzle wraps the underlying Postgres error in a DrizzleQueryError
    // whose own .message is a generic "Failed query: ..." — the trigger's
    // actual RAISE EXCEPTION text (asserted here) is on .cause.message.
    let caught;
    try {
      await withOrgContext(orgA.id, (db) =>
        db.update(negotiationIssues).set({ targetValue: 1 }).where(eq(negotiationIssues.id, issueId)),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.cause?.message ?? caught.message).toMatch(/retired version/);
  });

  test('at most one pending bot message per negotiation is enforced by the database', async () => {
    const orgA = await createOrgWithMembership('PendingMsgOrgA');
    const { negotiation } = await withOrgContext(orgA.id, (db) => createNegotiation(db, orgA.id));

    await withOrgContext(orgA.id, (db) =>
      db.insert(messages).values({
        orgId: orgA.id,
        negotiationId: negotiation.id,
        role: 'bot',
        content: 'first pending reply',
        isPending: true,
        visibleAt: new Date(Date.now() + 30_000),
      }),
    );

    await expect(
      withOrgContext(orgA.id, (db) =>
        db.insert(messages).values({
          orgId: orgA.id,
          negotiationId: negotiation.id,
          role: 'bot',
          content: 'second pending reply',
          isPending: true,
          visibleAt: new Date(Date.now() + 60_000),
        }),
      ),
    ).rejects.toThrow();
  });
});
