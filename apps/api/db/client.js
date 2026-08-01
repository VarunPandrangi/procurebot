// apps/api/db/client.js
//
// The only place in this codebase allowed to open a database connection
// capable of touching a tenant-scoped table. There is no exported `db`
// singleton and no exported raw `sql` client — the only two ways to get a
// query handle are `withOrgContext(orgId, fn)` and
// `withNewOrganization({name, slug}, fn)`, and both hand out a handle
// that only exists inside a transaction where the org context has
// already been established before `fn` runs. A route handler that wants
// to query the database has no path to do so that skips setting
// `app.org_id` — the tenant-isolation checklist's rule 1 ("every query
// filters org_id, sourced from req.ctx.orgId") is enforced here
// structurally, not by convention.
//
// This is the primary control. drizzle/0001_row_level_security.sql's RLS
// policies are the backstop for the (structurally-prevented-but-still-
// possible-via-a-future-refactor-mistake) case where a query somehow runs
// without going through this file. Every query below still filters
// org_id explicitly — see db/queries/ once it exists — RLS is not a
// substitute for that filter, only insurance against forgetting it.
//
// Connects as procurebot_app (APP_DATABASE_URL), never as the migration-
// owning role. See drizzle/0001_row_level_security.sql: RLS does not
// restrict a superuser or the table owner, with or without FORCE — this
// was verified directly against this project's own dev database, where
// the first version of the RLS smoke test silently passed every isolation
// check while connected as the (superuser, by default in the official
// postgres Docker image) migration role.

import 'dotenv/config';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql as rawSql } from 'drizzle-orm';
import * as schema from './schema.js';

if (!process.env.APP_DATABASE_URL) {
  throw new Error(
    'APP_DATABASE_URL is not set. This must point at the procurebot_app role, ' +
    'not the migration-owning role in DATABASE_URL — see .env.example.',
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value, label) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new Error(`${label} must be a UUID string, got: ${JSON.stringify(value)}`);
  }
}

// A single postgres.js client, reused across the process, wrapped in a
// single Drizzle instance. Both are module-private — neither is exported.
// The only way anything outside this file gets a query handle is through
// `withOrgContext`/`withNewOrganization` below, both of which go through
// `db.transaction(...)`.
//
// Deliberately `db.transaction(...)`, not `sql.begin()` +
// `drizzle(tx, {...})` re-wrapped per call: Drizzle's own `transaction()`
// dedicates a connection and constructs the transaction-scoped query
// builder internally, reusing the outer instance's already-initialized
// session options. Calling `drizzle()` a second time on the raw
// postgres.js transaction object (as an earlier version of this file did)
// throws `Cannot read properties of undefined (reading 'parsers')` —
// `drizzle()`'s postgres-js constructor expects a top-level client with an
// `.options.parsers` table already attached, which the object handed to a
// `sql.begin()` callback does not carry in this version of `postgres`.
// This was caught by test/tenant-isolation.test.js failing outright, not
// by a subtler runtime issue — every one of that suite's tests exercises
// this code path.
const client = postgres(process.env.APP_DATABASE_URL, {
  max: Number(process.env.DB_POOL_MAX || 10),
  idle_timeout: 30,
  connect_timeout: 10,
});
const db = drizzle(client, { schema });

// Sets the org context for exactly this transaction, via `set_config(...,
// true)` rather than `SET LOCAL app.org_id = <value>` — SET does not
// accept a bound parameter for its value in Postgres's wire protocol,
// so a raw `SET LOCAL` would require string-interpolating orgId into the
// SQL text. set_config is an ordinary function call and takes a normal
// bind parameter, so orgId never touches SQL text construction.
//
// Deliberately never calls RESET or `SET ... TO DEFAULT` on app.org_id
// anywhere in this file. Confirmed directly (see
// drizzle/0001_row_level_security.sql's header comment): a custom GUC
// that has been touched and then explicitly cleared settles to an empty
// string, not NULL, which is exactly what the RLS policies' NULLIF(...)
// guards against — but there is no reason to rely on that guard when the
// simpler rule is "never clear it explicitly; let the transaction
// boundary do it." Nothing in this file needs the GUC to be cleared
// mid-connection; `db.transaction()` already isolates each transaction on
// its own dedicated connection for its own duration.
async function setOrgContext(tx, orgId) {
  assertUuid(orgId, 'orgId');
  await tx.execute(rawSql`select set_config('app.org_id', ${orgId}, true)`);
}

/**
 * Run `fn(tx)` inside a transaction scoped to `orgId`. `tx` is a Drizzle
 * query builder bound to that transaction's dedicated connection; every
 * query issued through it is subject to the tenant_isolation RLS policy
 * for that org for the lifetime of the callback. This is the entry point
 * every route handler and background job uses for anything touching an
 * existing organization's data.
 *
 * Still filter org_id explicitly in every query issued inside `fn` — see
 * the file header. `withOrgContext` sets the backstop; it does not remove
 * the requirement for the primary control.
 */
export async function withOrgContext(orgId, fn) {
  assertUuid(orgId, 'orgId');
  return db.transaction(async (tx) => {
    await setOrgContext(tx, orgId);
    return fn(tx);
  });
}

/**
 * The one bootstrap exception: creating a brand-new organization, where
 * there is no existing org_id to scope by yet. Client.js owns the entire
 * bootstrap sequence — the organizations row, its id, and setting the org
 * context — so there is no step a caller can forget. `fn(tx, org)`
 * receives an already-scoped query handle and the already-created org;
 * everything `fn` does through `tx` (the founding membership row, etc.)
 * runs under normal, fully-scoped RLS like any other transaction.
 *
 * The org's id is generated here in application code with
 * `randomUUID()`, not left to the column's `DEFAULT gen_random_uuid()`,
 * and the INSERT deliberately does not use `.returning()`. Both are
 * required, not stylistic: Postgres RLS requires a row to satisfy an
 * applicable SELECT-visible USING clause for RETURNING to hand it back,
 * and the organizations_bootstrap_insert policy is INSERT-only by design
 * — it grants no SELECT visibility, because a policy that did would let
 * an unscoped connection read every organization in the table, not just
 * the one it is creating. Confirmed the hard way: an earlier version of
 * this function used `.insert(organizations).values(...).returning()`
 * and failed with "new row violates row-level security policy for table
 * organizations" on every call — the INSERT itself was permitted, but
 * RETURNING's implicit visibility check was not, and Postgres reports
 * both failure modes under the same error. Knowing the id up front avoids
 * needing it back at all.
 */
export async function withNewOrganization({ name, slug, planKey }, fn) {
  if (!name || !slug) {
    throw new Error('withNewOrganization requires { name, slug }');
  }
  const orgId = randomUUID();
  return db.transaction(async (tx) => {
    await tx.insert(schema.organizations).values({
      id: orgId,
      name,
      slug,
      ...(planKey ? { planKey } : {}),
    });
    await setOrgContext(tx, orgId);
    const org = { id: orgId, name, slug, planKey: planKey ?? 'free' };
    return fn(tx, org);
  });
}

/** Closes the pool. Call once, on process shutdown — tests and scripts only. */
export async function closeDb() {
  await client.end({ timeout: 5 });
}
