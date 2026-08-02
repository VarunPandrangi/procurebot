-- Row-level security for org_invites, and the pre-authentication lookup
-- policies the buyer and supplier auth flows both need.
--
-- ---------------------------------------------------------------------------
-- org_invites: same tenant_isolation shape as every other tenant-scoped
-- table in 0001_row_level_security.sql. ENABLE alone is not enough — see
-- that file's comment on FORCE: 0001's ALTER DEFAULT PRIVILEGES grants
-- procurebot_app access to every table created afterward automatically,
-- so a table that gets the grant but never gets FORCE ROW LEVEL SECURITY
-- is silently readable by the app role from any org context. This
-- migration is exactly that follow-up case, so both statements are here
-- explicitly rather than assumed to have carried over.
-- ---------------------------------------------------------------------------

ALTER TABLE "org_invites" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_invites" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY "tenant_isolation" ON "org_invites"
  USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Lookup-by-secret policies.
--
-- The problem: supplier_access_tokens, supplier_sessions, and org_invites
-- are all RLS-protected on app.org_id — correctly, since every ordinary
-- read of them must be scoped to the organization that owns them. But the
-- flows that consume these tables (a supplier clicking an emailed link, a
-- supplier resuming a session, an invitee clicking an invite link, the
-- Resend delivery webhook) all arrive with NO org context, because
-- resolving the org IS what the lookup is for. procurebot_app is
-- NOBYPASSRLS, so an unscoped SELECT against any of these tables returns
-- zero rows today — there is no way to find the row that would tell the
-- caller which org to scope to next.
--
-- The fix is a second, narrow, SELECT-only permissive policy per table,
-- each keyed on its own custom GUC that only db/client.js's lookup*
-- functions ever set (app.lookup_token_hash, app.lookup_session_token_hash,
-- app.lookup_invite_token_hash, app.lookup_email_provider_message_id).
-- Postgres combines multiple permissive policies on the same table with
-- OR, so this WIDENS what SELECT can find without touching INSERT/UPDATE/
-- DELETE at all — those remain governed solely by tenant_isolation's FOR
-- ALL policy, which still requires app.org_id to be set correctly. An
-- unscoped connection can therefore locate a token row by the secret it
-- already possesses, and can do nothing else to it. Knowledge of the
-- token is the authorization; this is the same trust model the token
-- itself already represents, just extended one query earlier.
--
-- Each policy exposes at most one row (the unique constraint on the hash
-- column), and only to a caller presenting the exact hash — not a prefix,
-- not a pattern, an equality match on a SHA-256 digest. NULLIF(..., '')
-- for the same reason as everywhere else in this file's sibling
-- 0001_row_level_security.sql: a touched-then-cleared custom GUC on a
-- pooled connection settles to empty string, not NULL, and without the
-- NULLIF guard that turns "forgot to set the lookup GUC" into a hard
-- ::uuid-style error instead of a clean zero-row result. Here it is a text
-- equality, not a uuid cast, so the failure mode without NULLIF would be
-- "matches a row whose hash column is literally empty" rather than a
-- thrown exception — worse, not just uglier — which is exactly why the
-- guard is applied uniformly rather than only where it throws.
-- ---------------------------------------------------------------------------

CREATE POLICY "lookup_by_token_hash" ON "supplier_access_tokens" FOR SELECT
  USING ("token_hash" = NULLIF(current_setting('app.lookup_token_hash', true), ''));
--> statement-breakpoint

CREATE POLICY "lookup_by_email_provider_message_id" ON "supplier_access_tokens" FOR SELECT
  USING ("email_provider_message_id" = NULLIF(current_setting('app.lookup_email_provider_message_id', true), ''));
--> statement-breakpoint

CREATE POLICY "lookup_by_session_token_hash" ON "supplier_sessions" FOR SELECT
  USING ("session_token_hash" = NULLIF(current_setting('app.lookup_session_token_hash', true), ''));
--> statement-breakpoint

CREATE POLICY "lookup_by_token_hash" ON "org_invites" FOR SELECT
  USING ("token_hash" = NULLIF(current_setting('app.lookup_invite_token_hash', true), ''));
--> statement-breakpoint

CREATE POLICY "lookup_by_email_provider_message_id" ON "org_invites" FOR SELECT
  USING ("email_provider_message_id" = NULLIF(current_setting('app.lookup_email_provider_message_id', true), ''));
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Documentation, matching the convention 0001 established of leaving the
-- important invariants as COMMENTs that survive independently of any code
-- comment.
-- ---------------------------------------------------------------------------

COMMENT ON POLICY "lookup_by_token_hash" ON "supplier_access_tokens" IS
  'Pre-authentication lookup for the supplier access-link flow. SELECT-only, additive with tenant_isolation via OR — writes still require app.org_id. See apps/api/db/client.js lookupSupplierAccessToken().';
--> statement-breakpoint

COMMENT ON POLICY "lookup_by_session_token_hash" ON "supplier_sessions" IS
  'Pre-authentication lookup for resuming a supplier session from its cookie. SELECT-only. See apps/api/db/client.js lookupSupplierSession().';
--> statement-breakpoint

COMMENT ON POLICY "lookup_by_token_hash" ON "org_invites" IS
  'Pre-authentication lookup for teammate invite acceptance. SELECT-only. See apps/api/db/client.js lookupOrgInvite().';
--> statement-breakpoint

COMMENT ON TABLE "user_sessions" IS
  'Deliberately has NO row-level security, matching users — see drizzle/0001_row_level_security.sql. The session row is what tells the application which org to scope to, so it must be readable before app.org_id has a value.';
