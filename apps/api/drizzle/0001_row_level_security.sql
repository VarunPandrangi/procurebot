-- Row-level security, the deferred cross-table foreign key, the
-- negotiation_issues immutability trigger, and documentation comments that
-- need to survive as long as the schema does.
--
-- RLS here is a BACKSTOP, not the primary control. Every query in
-- application code still filters org_id explicitly in its WHERE clause
-- (see apps/api/db/client.js and .claude/rules/tenant-isolation.md) — RLS
-- exists so that a query which forgets that filter fails closed (returns
-- zero rows) instead of leaking another organization's data. Never write
-- code that relies on RLS alone to scope a query.
--
-- The mechanism: every tenant-scoped table gets a single policy keyed on
-- NULLIF(current_setting('app.org_id', true), '')::uuid.
--
-- The NULLIF is not defensive styling — it fixes a real bug found while
-- writing the smoke test for this migration (drizzle/_smoke_test.sql). A
-- session/transaction that has NEVER referenced the custom GUC app.org_id
-- at all does see current_setting('app.org_id', true) as SQL NULL, exactly
-- as expected: `org_id = NULL` is never true, so the table is empty from
-- that connection's point of view. But a custom (non-built-in) GUC that
-- HAS been touched and then cleared — by `RESET app.org_id`, by `SET
-- app.org_id TO DEFAULT`, or simply by the transaction that ran `SET LOCAL
-- app.org_id = '...'` reaching COMMIT — settles to an EMPTY STRING, not
-- NULL. Confirmed directly against Postgres 16: after such a transaction
-- commits, `current_setting('app.org_id', true) IS NULL` evaluates to
-- false on the very next transaction on the same connection, and a bare
-- `org_id = current_setting('app.org_id', true)::uuid` throws `invalid
-- input syntax for type uuid: ""` instead of returning zero rows. On a
-- pooled connection — where the "next transaction on the same connection"
-- is a different, unrelated request — that turns "forgot to scope this
-- query" from a graceful empty result into a hard 500 for every
-- subsequent request on that connection, until something calls SET LOCAL
-- again. NULLIF(..., '') collapses both the never-touched and the
-- touched-then-cleared states to NULL before the cast, so both behave
-- identically: zero rows, no exception, regardless of what happened
-- earlier on the same physical connection. Verified: no scenario tested
-- leaked one organization's actual data into another's transaction — the
-- bug this closes is an availability/error-message one, not a
-- confidentiality one — but "a stray query throws a 500" is still a worse
-- outcome than "a stray query returns nothing," so this is fixed at the
-- policy level rather than left as a client.js discipline problem.
--
-- apps/api/db/client.js additionally makes it structurally impossible to
-- run a tenant query outside a transaction that has called `SET LOCAL
-- app.org_id`, and never issues a bare RESET on it — see that file's
-- comments for why RESET is avoided even though the policies no longer
-- strictly require avoiding it.
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- The runtime application role. This is not decorative: FORCE ROW LEVEL
-- SECURITY (below) still does not restrict a superuser, ever, under any
-- configuration — Postgres exempts superusers from RLS entirely, by
-- design, with no override. Confirmed directly against this project's own
-- dev database: the Docker postgres image's POSTGRES_USER is created as
-- the cluster's initial superuser, and the first version of the smoke test
-- for this migration (drizzle/_smoke_test.sql) silently passed every
-- isolation check while connected as that role — RLS was never actually
-- being exercised. If the application ever connects as the migration-
-- running/table-owning role, every policy in this file is inert and the
-- tenant-isolation checklist's "backstop" does not exist.
--
-- procurebot_app is created here WITHOUT a password. Its password is set
-- out of band, once, per environment (`ALTER ROLE procurebot_app WITH
-- PASSWORD '...'`, run by hand or by deployment tooling, never committed —
-- CLAUDE.md: never write a real secret into a file in this repo). Until a
-- password is set, the role cannot authenticate at all, which is the
-- correct default. Migrations continue to run as the table-owning role
-- (whatever DATABASE_URL points drizzle-kit at); only the running
-- application connects as procurebot_app.
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'procurebot_app') THEN
    CREATE ROLE "procurebot_app" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- FORCE is not optional. ENABLE ROW LEVEL SECURITY alone does not apply to
-- the table owner — and the application's runtime database role is very
-- likely the same role that owns these tables (it ran the migrations).
-- Without FORCE, RLS would be silently inert for the exact role that needs
-- it. FORCE does not restrict superusers, who always bypass RLS; if the
-- runtime role for production ever gains superuser or BYPASSRLS, this
-- entire backstop is void regardless of FORCE — the runtime role must stay
-- an ordinary role. That is exactly why procurebot_app above is created
-- with NOSUPERUSER and NOBYPASSRLS explicitly, not left at the default.
-- ---------------------------------------------------------------------------

ALTER TABLE "memberships" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memberships" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_contacts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_contacts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "negotiation_batches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "negotiation_batches" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "negotiations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "negotiations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "negotiation_issues" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "negotiation_issues" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "messages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "message_renditions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "message_renditions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "extractions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "extractions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "policy_decisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "policy_decisions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concession_ledger" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concession_ledger" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_access_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_access_tokens" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_sessions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "subscriptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "subscriptions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "usage_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "usage_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "audit_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "audit_log" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organizations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- "users" deliberately has NO row-level security. A user's identity row is
-- not organization-scoped data — the same person can belong to several
-- organizations (docs/DECISION-supplier-access.md Part 2), and login must
-- be able to look up a user by email before any org context exists to set
-- app.org_id to. Tenancy for a user's *access* is entirely mediated by
-- `memberships`, which does carry org_id and does have RLS.
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- One policy per table: USING governs which existing rows are visible
-- (SELECT/UPDATE/DELETE), WITH CHECK governs which new/modified rows are
-- permitted (INSERT/UPDATE). A single FOR ALL policy with both clauses
-- covers every command with one rule per table.
-- ---------------------------------------------------------------------------

CREATE POLICY "tenant_isolation" ON "memberships"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "supplier_contacts"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "negotiation_batches"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "negotiations"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "negotiation_issues"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

-- Note: buyer-vs-supplier visibility of pending bot messages (decision 2's
-- audience-scoped filtering — the buyer sees a pending reply and its
-- countdown, the supplier does not) is deliberately NOT encoded here. RLS
-- enforces the organization boundary; who-sees-what-within-an-organization
-- is an application-layer concern applied on top, in the route that reads
-- messages, because the supplier's session is authorized for exactly one
-- negotiation within the org, not the whole org's message history.
CREATE POLICY "tenant_isolation" ON "messages"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "message_renditions"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "extractions"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "policy_decisions"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "concession_ledger"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "supplier_access_tokens"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "supplier_sessions"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "subscriptions"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "usage_events"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "audit_log"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- organizations: there is no org_id column on this table — the row's own
-- id IS the organization's identity, so the policy is keyed on id, not
-- org_id.
--
-- Bootstrap exception: creating a NEW organization (signup) happens before
-- any org context exists to set app.org_id to — there is no row yet to
-- scope by. The tenant_isolation policy's WITH CHECK would block every
-- signup, since current_setting('app.org_id', true) is NULL at that point
-- and `id = NULL` is never true. A second, INSERT-only policy permits
-- creating an organization specifically when no org context is set. This
-- does not weaken isolation: it permits creating a brand-new row, never
-- reading or modifying an existing one, and "no org context set" is
-- already the fail-closed state for every other table.
--
-- The application's signup flow must, within one transaction: (1) INSERT
-- INTO organizations with no org context set, capturing the new id; (2)
-- SET LOCAL app.org_id to that id immediately afterward, in the same
-- transaction; (3) INSERT the founding membership row under normal,
-- fully-scoped RLS. See apps/api/db/client.js.
-- ---------------------------------------------------------------------------

CREATE POLICY "tenant_isolation" ON "organizations"
  USING ("id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

CREATE POLICY "organizations_bootstrap_insert" ON "organizations"
  FOR INSERT
  WITH CHECK (NULLIF(current_setting('app.org_id', true), '') IS NULL);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Grant the runtime role table access. RLS policies restrict WHICH rows a
-- role can touch; they do not by themselves grant the underlying SQL
-- privilege to touch rows at all. Without these grants, procurebot_app
-- could authenticate but every query would fail with a permission error
-- regardless of RLS. The DEFAULT PRIVILEGES statement covers tables
-- created by future migrations automatically — the alternative is that
-- someone eventually gets a permission-denied error on a new table, "just
-- runs it as the owner role to fix it," and reintroduces an RLS bypass by
-- accident.
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA "public" TO "procurebot_app";
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "public" TO "procurebot_app";
--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "public" TO "procurebot_app";
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "public"
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "procurebot_app";
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA "public"
  GRANT USAGE, SELECT ON SEQUENCES TO "procurebot_app";
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- The deferred composite foreign key. negotiations.pending_message_id and
-- messages.negotiation_id reference each other's tables, and drizzle's
-- composite foreignKey() builder evaluates its column arguments eagerly at
-- module-load time, so it cannot forward-reference a table declared later
-- in db/schema.js. Both tables now exist, so this is a plain ALTER TABLE.
-- ON DELETE SET NULL, not CASCADE or RESTRICT: this column is a polling
-- cache (see db/schema.js), not the source of truth for "is a bot reply
-- pending" — that invariant is the partial unique index
-- messages_one_pending_bot_message_idx. If the referenced message row were
-- ever removed, the correct behavior is for the cache to clear, not to
-- block the delete or cascade into deleting the negotiation.
-- ---------------------------------------------------------------------------

ALTER TABLE "negotiations"
  ADD CONSTRAINT "negotiations_pending_message_org_fk"
  FOREIGN KEY ("pending_message_id", "org_id")
  REFERENCES "public"."messages"("id", "org_id")
  ON DELETE SET NULL;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- negotiation_issues immutability. version/is_current only ever transition
-- true -> false; once a row has been superseded it must never be modified
-- again, because every policy_decisions.state_snapshot references specific
-- issue rows by id, and silently mutating a "closed" version would corrupt
-- deterministic replay (docs/NEGOTIATION-ENGINE.md's "what to measure"
-- section — replaying the 20 historical negotiations through each engine
-- version only means something if past state is truly frozen). The
-- transition itself (is_current true -> false, e.g. when a new version is
-- created) is allowed; any further UPDATE to a row that is already
-- retired is not.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION prevent_issue_mutation() RETURNS trigger AS $$
BEGIN
  IF OLD.is_current = false THEN
    RAISE EXCEPTION
      'negotiation_issues row % (negotiation %, issue_key %, version %) is a retired version and cannot be modified',
      OLD.id, OLD.negotiation_id, OLD.issue_key, OLD.version
      USING ERRCODE = 'raise_exception';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER "negotiation_issues_immutable_once_superseded"
  BEFORE UPDATE ON "negotiation_issues"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_issue_mutation();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- audit_log immutability. Append-only by convention in application code;
-- this makes it true regardless of what application code does. No route
-- should ever issue an UPDATE or DELETE against this table.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION prevent_audit_log_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not permitted', TG_OP
    USING ERRCODE = 'raise_exception';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER "audit_log_append_only"
  BEFORE UPDATE OR DELETE ON "audit_log"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_mutation();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- The single most important constraint to preserve on any future
-- migration: supplier_contacts is scoped per organization and must never
-- become globally unique or globally deduplicated.
-- ---------------------------------------------------------------------------

COMMENT ON TABLE "supplier_contacts" IS
  'Scoped per buyer organization. NEVER add a global unique index or deduplication on email — Company A and Company B negotiating with the same real-world vendor must produce two independent rows that never join. A global supplier table is one join away from letting one customer infer who another customer buys from. See docs/DECISION-supplier-access.md.';
--> statement-breakpoint

COMMENT ON CONSTRAINT "supplier_contacts_org_id_email_key" ON "supplier_contacts" IS
  'Deliberately (org_id, email), not (email) alone. Do not narrow this to a bare email unique constraint.';
--> statement-breakpoint

COMMENT ON TABLE "negotiation_issues" IS
  'Versioned and immutable once superseded — see the negotiation_issues_immutable_once_superseded trigger. Editing weights or floors mid-negotiation must insert a new version (is_current = true, version = version + 1) and flip the prior row''s is_current to false in the same statement; it must never UPDATE a value/target/walk_away/weight column on an existing row in place.';
