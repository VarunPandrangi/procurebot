// apps/api/db/schema.js
//
// Postgres schema for ProcureBot, via Drizzle ORM. Source of truth for
// `drizzle-kit generate`. See docs/ARCHITECTURE.md, docs/AUDIT.md,
// docs/NEGOTIATION-ENGINE.md, and docs/DECISION-supplier-access.md for the
// decisions this file encodes.
//
// Conventions:
// - Every table's primary key is a random uuid. No sequential integers
//   anywhere in the schema — externally-visible identifiers must not be
//   enumerable.
// - Every tenant-scoped table carries a non-null `orgId`, indexed, and a
//   direct FK to `organizations.id`.
// - Where a tenant-scoped table is referenced by another tenant-scoped
//   table, the reference is a COMPOSITE foreign key on (id, orgId), not a
//   bare id FK. This makes it structurally impossible for a child row to
//   point at a parent belonging to a different organization — the database
//   rejects the insert rather than relying on application code to have
//   copied `orgId` correctly. Tables that are referenced this way declare a
//   `unique(id, orgId)` constraint; see the per-table comments below.
// - Money and issue values are integer minor units, `bigint` (JS number
//   mode — negotiation values never approach 2^53), with an explicit
//   currency column. `usage_events.costMicros` and `negotiationIssues`
//   values are deliberate departures from plain integer-minor-units
//   (documented at each column) because sub-cent LLM costs and >2-decimal
//   Indian per-unit pricing both lose precision at minor-unit granularity.
// - All timestamps are `timestamptz`.
// - Two genuinely circular references exist in the domain (a negotiation
//   points at its currently-pending bot message; that message points back
//   at its negotiation). See the comment on `negotiations.pendingMessageId`
//   for how this is resolved.

import { sql } from 'drizzle-orm';
import {
  pgTable,
  pgEnum,
  uuid,
  text,
  integer,
  bigint,
  smallint,
  boolean,
  timestamp,
  jsonb,
  char,
  index,
  uniqueIndex,
  unique,
  foreignKey,
  check,
} from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// Enums — reserved for small, stable, core-identity sets. Anything expected
// to grow as the negotiation engine or billing evolves (policy `move`,
// `usage_events.purpose`, issue `value_kind`) is plain `text` instead, so
// adding a new value never requires an `ALTER TYPE` migration coordinated
// across every table that uses it.
// ---------------------------------------------------------------------------

export const membershipRole = pgEnum('membership_role', ['owner', 'admin', 'member']);

export const messageRole = pgEnum('message_role', ['buyer', 'supplier', 'bot', 'system']);

export const issueDirection = pgEnum('issue_direction', ['lower_is_better', 'higher_is_better']);

// Lifecycle state. 'closed' is deliberately generic — the *why* lives in
// outcomeReason, which is required to distinguish concluded / walked_away /
// expired / abandoned as separate values. Never collapse those four into a
// single status value; that is exactly the distinction the audit's missing
// `final_agreement_terms` column made unrecoverable.
export const negotiationStatus = pgEnum('negotiation_status', [
  'draft',
  'awaiting_supplier',
  'active',
  'escalated',
  'closed',
]);

export const outcomeReason = pgEnum('outcome_reason', [
  'concluded',
  'walked_away',
  'expired',
  'abandoned',
]);

export const extractionStatus = pgEnum('extraction_status', ['pending', 'succeeded', 'failed']);

export const concessionDirection = pgEnum('concession_direction', ['given', 'received']);

export const keySource = pgEnum('key_source', ['platform', 'org_byok']);

export const actorType = pgEnum('actor_type', ['user', 'supplier', 'system', 'bot']);

export const emailDeliveryStatus = pgEnum('email_delivery_status', [
  'queued',
  'sent',
  'delivered',
  'bounced',
  'complained',
]);

export const renditionVerdict = pgEnum('rendition_verdict', ['passed', 'rejected']);

export const subscriptionStatus = pgEnum('subscription_status', [
  'trialing',
  'active',
  'past_due',
  'canceled',
]);

// ---------------------------------------------------------------------------
// organizations — the tenant. Everything else hangs off this.
// ---------------------------------------------------------------------------

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  planKey: text('plan_key').notNull().default('free'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  slugUnique: unique('organizations_slug_key').on(t.slug),
}));

// ---------------------------------------------------------------------------
// users — identity only. No org data lives here; membership carries that.
// Email is normalized to lowercase by the application before insert; the
// CHECK is a backstop, not the primary defense, matching how RLS relates to
// app-level org filtering elsewhere in this schema.
// ---------------------------------------------------------------------------

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull(),
  passwordHash: text('password_hash'),
  emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),

  // The org a login or magic-link consumption creates a session against
  // when the caller hasn't specified one. Exists because `memberships` —
  // the table that actually answers "which orgs does this user belong
  // to" — is RLS-scoped to org_id (drizzle/0001_row_level_security.sql),
  // and login-by-email is exactly the case where no org_id is known yet.
  // Rather than add another SELECT-only lookup policy (the
  // supplier-token/invite pattern in drizzle/0003) keyed on user_id —
  // which would let any caller holding a user's id enumerate every org
  // they belong to, a wider disclosure than a single-purpose token
  // lookup — the default org is denormalized onto the one table that
  // already has no RLS and is already read pre-auth. Set once at signup
  // (or first magic-link signup) inside the same transaction that creates
  // the organization, so it is never null for an account created through
  // the auth flow. Nullable rather than NOT NULL because pre-existing
  // paths that insert a bare user row — scripts/import-legacy-sqlite.js's
  // ensureUser, and test/tenant-isolation.test.js's seeded shared user —
  // predate this column and intentionally create identity-only rows with
  // no org of their own; login treats null here as "cannot determine a
  // default org" rather than crashing. ON DELETE SET NULL, not RESTRICT:
  // this column is a login convenience pointer, not the record of
  // membership — memberships.orgId is that, and it enforces its own FK.
  defaultOrgId: uuid('default_org_id').references(() => organizations.id, { onDelete: 'set null' }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  emailUnique: unique('users_email_key').on(t.email),
  emailLowercase: check('users_email_lowercase_ck', sql`${t.email} = lower(${t.email})`),
}));

// ---------------------------------------------------------------------------
// memberships — user <-> org, with role. A user with no membership row has
// no access to any organization's data; this table is the entire authority
// boundary for buyer-side access.
// ---------------------------------------------------------------------------

export const memberships = pgTable('memberships', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  role: membershipRole('role').notNull().default('member'),
  invitedByUserId: uuid('invited_by_user_id').references(() => users.id),
  invitedAt: timestamp('invited_at', { withTimezone: true }).notNull().defaultNow(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('memberships_org_id_idx').on(t.orgId),
  userIdx: index('memberships_user_id_idx').on(t.userId),
  orgUserUnique: unique('memberships_org_id_user_id_key').on(t.orgId, t.userId),
}));

// ---------------------------------------------------------------------------
// user_sessions — the buyer-side session store.
//
// Deliberately has NO row-level security, for the same reason `users`
// doesn't (see drizzle/0001_row_level_security.sql): the session row is
// what *tells* the application which organization to scope to, so it must
// be readable before any org context exists. `activeOrgId` is the org the
// session is currently acting as; it is written at login and at explicit
// org switch, and it is the ONLY source `req.ctx.orgId` is ever derived
// from.
//
// Only the SHA-256 of the session token is stored. The raw value exists in
// exactly two places — the httpOnly cookie in the user's browser, and the
// variable holding it for the microseconds between generation and
// Set-Cookie. A database dump does not grant anyone a session.
//
// Session fixation: login and magic-link consumption always INSERT a new
// row and revoke whatever session the request arrived with. A pre-auth
// token is never promoted to an authenticated one.
// ---------------------------------------------------------------------------

export const userSessions = pgTable('user_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  activeOrgId: uuid('active_org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),

  sessionTokenHash: text('session_token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),

  ip: text('ip'),
  userAgent: text('user_agent'),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  tokenHashUnique: unique('user_sessions_session_token_hash_key').on(t.sessionTokenHash),
  userIdx: index('user_sessions_user_id_idx').on(t.userId),
  expiresIdx: index('user_sessions_expires_at_idx').on(t.expiresAt),
}));

// ---------------------------------------------------------------------------
// email_verification_tokens — verification is deferred, not skipped
// (docs/DESIGN-PRINCIPLES.md: "Verify email later — after first value, not
// before it"). The user reaches the product unverified; `users.
// emailVerifiedAt` gates exactly two actions, inviting a teammate and
// sending a real negotiation.
//
// No RLS: not organization-scoped, and consumed by a click from an email
// client that carries no session.
// ---------------------------------------------------------------------------

export const emailVerificationTokens = pgTable('email_verification_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  tokenHashUnique: unique('email_verification_tokens_token_hash_key').on(t.tokenHash),
  userIdx: index('email_verification_tokens_user_id_idx').on(t.userId),
}));

// ---------------------------------------------------------------------------
// magic_link_tokens — passwordless login, and passwordless signup.
//
// Keyed on `email`, NOT on `userId`, and this is the load-bearing detail.
// docs/DESIGN-PRINCIPLES.md's signup flow is "email + password, or 'email
// me a link'" on screen 1, and "company name" on screen 2. If this table
// referenced a user row, requesting a magic link for an unknown address
// would have to create that user first — and a user would then exist with
// no organization, breaking the invariant that a user always belongs to at
// least one org.
//
// Keyed on email instead, the flow stays honest: the token proves control
// of an inbox and nothing else. On consumption, a known address gets a
// session; an unknown address must also supply a company name, and user +
// organization + membership are created together in one transaction.
//
// No RLS: pre-authentication by definition, and not organization-scoped.
// ---------------------------------------------------------------------------

export const magicLinkTokens = pgTable('magic_link_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull(),
  tokenHash: text('token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  requestIp: text('request_ip'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  tokenHashUnique: unique('magic_link_tokens_token_hash_key').on(t.tokenHash),
  emailIdx: index('magic_link_tokens_email_idx').on(t.email),
  emailLowercase: check('magic_link_tokens_email_lowercase_ck', sql`${t.email} = lower(${t.email})`),
}));

// ---------------------------------------------------------------------------
// org_invites — teammate invitations.
//
// A separate table rather than a "pending membership" row, because
// `memberships.userId` is NOT NULL with a foreign key to `users`: an
// invitation to an address that has never signed up has nowhere to live in
// that table without inventing a half-real user row. Keeping `users`
// meaning "a person who has actually authenticated" is worth one extra
// table — it keeps every future login, email, and member-count query from
// having to distinguish real users from placeholders.
//
// Tenant-scoped, so it carries org_id and gets the ordinary
// tenant_isolation policy. But acceptance happens from an email link with
// no session and no org context, so it also gets a SELECT-only lookup
// policy keyed on the token hash — see
// drizzle/0003_auth_lookup_policies.sql.
// ---------------------------------------------------------------------------

export const orgInvites = pgTable('org_invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  email: text('email').notNull(),
  role: membershipRole('role').notNull().default('member'),

  tokenHash: text('token_hash').notNull(),
  invitedByUserId: uuid('invited_by_user_id').notNull().references(() => users.id),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),

  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  acceptedByUserId: uuid('accepted_by_user_id').references(() => users.id),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),

  // Same delivery-state columns supplier_access_tokens already carries, so
  // the Resend webhook can update either table through one code path.
  emailStatus: emailDeliveryStatus('email_status').notNull().default('queued'),
  emailProviderMessageId: text('email_provider_message_id'),
  emailSentAt: timestamp('email_sent_at', { withTimezone: true }),
  emailDeliveredAt: timestamp('email_delivered_at', { withTimezone: true }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('org_invites_org_id_idx').on(t.orgId),
  tokenHashUnique: unique('org_invites_token_hash_key').on(t.tokenHash),
  providerMessageIdx: index('org_invites_email_provider_message_id_idx').on(t.emailProviderMessageId),
  // One outstanding invite per address per org. Partial, so re-inviting
  // someone whose earlier invite was accepted or revoked is allowed.
  oneOutstandingPerEmail: uniqueIndex('org_invites_one_outstanding_per_email_idx')
    .on(t.orgId, t.email)
    .where(sql`${t.acceptedAt} is null and ${t.revokedAt} is null`),
  emailLowercase: check('org_invites_email_lowercase_ck', sql`${t.email} = lower(${t.email})`),
}));

// ---------------------------------------------------------------------------
// supplier_contacts — scoped per buyer organization. NEVER globally unique
// on email. Two organizations negotiating with the same real-world vendor
// must produce two independent rows that never join — deduplicating
// suppliers globally is one join away from letting Company A infer who
// Company B buys from (docs/DECISION-supplier-access.md). This is the
// single most important constraint in this file to preserve on any future
// migration.
// ---------------------------------------------------------------------------

export const supplierContacts = pgTable('supplier_contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  companyName: text('company_name').notNull(),
  contactName: text('contact_name'),
  email: text('email').notNull(),
  phone: text('phone'),
  firstEngagedAt: timestamp('first_engaged_at', { withTimezone: true }),
  negotiationCount: integer('negotiation_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('supplier_contacts_org_id_idx').on(t.orgId),
  // Referenced by negotiations, supplier_access_tokens, supplier_sessions
  // via composite (id, orgId) foreign keys.
  idOrgUnique: unique('supplier_contacts_id_org_id_key').on(t.id, t.orgId),
  orgEmailUnique: unique('supplier_contacts_org_id_email_key').on(t.orgId, t.email),
  emailLowercase: check('supplier_contacts_email_lowercase_ck', sql`${t.email} = lower(${t.email})`),
}));

// ---------------------------------------------------------------------------
// negotiation_batches — one wizard pass fanned out to multiple suppliers.
// Not requested by name in ARCHITECTURE.md, but the wizard already creates
// one negotiation per supplier in a single submit (the audit's appendix
// calls this out as the most commercially interesting unexploited feature).
// A nullable parent costs nothing now and is painful to retrofit once
// negotiations exist standalone.
// ---------------------------------------------------------------------------

export const negotiationBatches = pgTable('negotiation_batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('negotiation_batches_org_id_idx').on(t.orgId),
  // Referenced by negotiations.batchId via composite (id, orgId) FK.
  idOrgUnique: unique('negotiation_batches_id_org_id_key').on(t.id, t.orgId),
}));

// ---------------------------------------------------------------------------
// negotiations
//
// Modeling note (inference, not stated explicitly in any of the four
// documents): docs/DESIGN-PRINCIPLES.md's wizard spec collects a single
// "item, quantity, supplier email" in step 1 and a single "price: target
// and walk-away" in step 2 — singular throughout, unlike the legacy
// items[] array. This schema follows that: one negotiation negotiates one
// item, against one supplier. Multi-item procurement is multiple
// negotiations, optionally grouped by negotiation_batches. If that reading
// is wrong and multi-item-per-negotiation is required, item_name/
// item_description below need to move to a child table and every
// negotiation_issues row needs an item reference — flagging this now
// because it is exactly the kind of modeling call that is expensive to
// reverse once negotiations exist.
//
// pendingMessageId is the one genuine circular reference in this schema:
// negotiations points at its current pending bot message, and that
// message's own row points back at this negotiation (messages.negotiationId
// composite-references negotiations(id, orgId)). Table creation order
// requires messages to be declared after negotiations, so negotiations
// cannot declare an inline FK to a table that doesn't exist yet when this
// file runs — and unlike Drizzle's single-column `.references(() => ...)`,
// which is a lazy thunk and genuinely supports circular pairs, the
// composite `foreignKey({ foreignColumns: [...] })` builder used
// throughout this file evaluates its arguments eagerly, so it cannot
// forward-reference a table defined later in the file (confirmed: an
// earlier draft tried exactly this via a standalone exported foreignKey()
// call and drizzle-kit silently dropped it — visible in the first
// generated migration as a column with no matching ALTER TABLE). The
// constraint is therefore added as raw SQL in
// drizzle/0001_row_level_security.sql, after both tables physically exist.
// `pendingMessageId` is left here as a plain, FK-less uuid column;
// the invariant it protects (at most one pending bot message per
// negotiation) is independently enforced by the partial unique index on
// `messages`, not by this pointer — this column is a polling cache, not a
// source of truth, so its FK is a data-quality backstop, not a correctness
// requirement.
// ---------------------------------------------------------------------------

export const negotiations = pgTable('negotiations', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  batchId: uuid('batch_id'),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  supplierContactId: uuid('supplier_contact_id').notNull(),

  name: text('name').notNull(),
  itemName: text('item_name').notNull(),
  itemDescription: text('item_description'),
  supplierRepresentativeName: text('supplier_representative_name'),
  currency: char('currency', { length: 3 }).notNull(),

  status: negotiationStatus('status').notNull().default('draft'),
  outcomeReason: outcomeReason('outcome_reason'),
  policyProfile: text('policy_profile').notNull().default('balanced'),

  deadlineAt: timestamp('deadline_at', { withTimezone: true }).notNull(),
  plannedRounds: integer('planned_rounds').notNull(),
  roundNumber: integer('round_number').notNull().default(0),

  // Computed once at open: the utility of the package that sits exactly at
  // every per-issue floor. Lets the wizard warn a buyer before a supplier
  // is ever contacted that their settings reject most of the achievable
  // space (see docs/AUDIT.md addendum on the two walk-away rules). Basis
  // points; may be negative if the utility function permits it.
  utilityAtAllFloorsBp: integer('utility_at_all_floors_bp'),

  // Cheap-polling projection (decision: polling, not a queue). The
  // authoritative invariant — at most one pending bot message per
  // negotiation — is the partial unique index on `messages`, not this
  // column. This is a denormalized pointer so the buyer-side poll is
  // `SELECT pending_reply_at FROM negotiations WHERE id = ?` instead of a
  // scan of messages on every poll tick.
  pendingMessageId: uuid('pending_message_id'),
  pendingReplyAt: timestamp('pending_reply_at', { withTimezone: true }),

  isDemo: boolean('is_demo').notNull().default(false),

  // Escalation — the bot stopped and is waiting on a human.
  //
  // status='escalated' has existed in the enum since 0000 and nothing set
  // it. services/botTurn.js recorded a needs_review outcome only as a
  // socket event to the buyer room plus an audit_log row, which makes it
  // ephemeral in the worst way: the supplier replies at an arbitrary
  // time, so the buyer is usually offline when it fires, and a refresh
  // loses it entirely. docs/DESIGN-PRINCIPLES.md calls this "the most
  // important state in the product... it must be impossible to miss",
  // which is not buildable on an event nobody received.
  //
  // escalationReason is one of botTurn's three: 'extraction_failed',
  // 'policy_undecided', 'render_failed'. escalationDetail carries the
  // specifics the buyer UI needs to say what decision is wanted (the
  // decided move, the rationale code, the attempt count). Cleared by
  // POST /negotiations/:id/resume or by the buyer posting a message.
  //
  // No CHECK interaction: 'escalated' is not 'closed', so
  // outcomeReasonOnlyWhenClosed and noPendingWhileClosed are unaffected.
  escalatedAt: timestamp('escalated_at', { withTimezone: true }),
  escalationReason: text('escalation_reason'),
  escalationDetail: jsonb('escalation_detail'),

  // Soft delete. `concession_ledger` references negotiations ON DELETE
  // RESTRICT, so a hard DELETE of a negotiation that reached the policy
  // engine fails at the database — and destroying the ledger would be the
  // wrong outcome anyway for a system holding other companies' commercial
  // terms. DELETE /negotiations/:id sets this column and closes the
  // negotiation; every buyer-facing query filters `deleted_at is null`,
  // and a deleted negotiation is a 404 thereafter, exactly like a
  // negotiation in another organization.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),

  openedAt: timestamp('opened_at', { withTimezone: true }),
  concludedAt: timestamp('concluded_at', { withTimezone: true }),
  concludedByActorType: actorType('concluded_by_actor_type'),
  concludedByUserId: uuid('concluded_by_user_id').references(() => users.id),
  concludedBySupplierContactId: uuid('concluded_by_supplier_contact_id'),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('negotiations_org_id_idx').on(t.orgId),
  statusIdx: index('negotiations_org_id_status_idx').on(t.orgId, t.status),
  // The list query every buyer sees on every page load: an org's
  // negotiations that have not been soft-deleted.
  liveIdx: index('negotiations_org_id_not_deleted_idx')
    .on(t.orgId, t.status)
    .where(sql`${t.deletedAt} is null`),
  // The dashboard's most important query: which negotiations in this org
  // are waiting on a human right now. Partial, so it stays tiny.
  escalatedIdx: index('negotiations_org_id_escalated_idx')
    .on(t.orgId, t.escalatedAt)
    .where(sql`${t.escalatedAt} is not null`),
  // Referenced by negotiation_issues, messages, extractions,
  // policy_decisions, concession_ledger, supplier_access_tokens,
  // supplier_sessions via composite (id, orgId) foreign keys.
  idOrgUnique: unique('negotiations_id_org_id_key').on(t.id, t.orgId),

  batchFk: foreignKey({
    columns: [t.batchId, t.orgId],
    foreignColumns: [negotiationBatches.id, negotiationBatches.orgId],
    name: 'negotiations_batch_org_fk',
  }),
  supplierContactFk: foreignKey({
    columns: [t.supplierContactId, t.orgId],
    foreignColumns: [supplierContacts.id, supplierContacts.orgId],
    name: 'negotiations_supplier_contact_org_fk',
  }),
  concludedBySupplierContactFk: foreignKey({
    columns: [t.concludedBySupplierContactId, t.orgId],
    foreignColumns: [supplierContacts.id, supplierContacts.orgId],
    name: 'negotiations_concluded_by_supplier_contact_org_fk',
  }),
  // pendingMessageId -> messages(id, orgId): added as raw SQL in
  // drizzle/0001_row_level_security.sql, not here. See the modeling note
  // above the table definition for why.

  currencyLength: check('negotiations_currency_length_ck', sql`char_length(${t.currency}) = 3`),
  plannedRoundsPositive: check('negotiations_planned_rounds_positive_ck', sql`${t.plannedRounds} > 0`),
  roundNumberNonNegative: check('negotiations_round_number_nonneg_ck', sql`${t.roundNumber} >= 0`),
  // Enforces decision 2's third sub-finding: a negotiation cannot be closed
  // while a bot reply is still pending delivery.
  noPendingWhileClosed: check(
    'negotiations_no_pending_while_closed_ck',
    sql`${t.status} <> 'closed' OR ${t.pendingMessageId} IS NULL`,
  ),
  outcomeReasonOnlyWhenClosed: check(
    'negotiations_outcome_reason_only_when_closed_ck',
    sql`(${t.status} = 'closed') = (${t.outcomeReason} IS NOT NULL)`,
  ),
}));

// ---------------------------------------------------------------------------
// negotiation_issues — every negotiable term (price, quantity, delivery,
// payment terms, warranty, freight) as a comparable number: target,
// walk-away, weight, concession budget. This is what makes the walk-away
// floor a code comparison instead of a string match, and what makes
// multi-issue utility possible.
//
// Immutable once superseded: a row's (isCurrent, version) only ever
// transitions true -> false, and a database trigger
// (prevent_issue_mutation, see drizzle/0001_policies.sql) blocks any UPDATE
// where the existing row already has isCurrent = false. Editing weights or
// floors mid-negotiation must create a new version, never rewrite history —
// every policy_decision's state_snapshot references specific issue rows,
// and silently mutating them would invalidate replay
// (docs/NEGOTIATION-ENGINE.md's "what to measure" section).
//
// valueScale: all issue values are bigints with an explicit decimal-place
// count baked in via valueScale, e.g. valueScale = 4 means the stored
// integer 1087500 represents 108.7500. This is what lets a ₹108.75/kg
// price and a 3.5-metric-ton quantity live in the same bigint
// representation, and is a deliberate departure from plain minor-units —
// Indian per-unit procurement pricing routinely exceeds 2 decimal places.
// ---------------------------------------------------------------------------

export const negotiationIssues = pgTable('negotiation_issues', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  negotiationId: uuid('negotiation_id').notNull(),

  issueKey: text('issue_key').notNull(),
  valueKind: text('value_kind').notNull(),
  direction: issueDirection('direction').notNull(),
  unitCode: text('unit_code'),
  currency: char('currency', { length: 3 }),
  valueScale: smallint('value_scale').notNull().default(0),

  quotedValue: bigint('quoted_value', { mode: 'number' }),
  targetValue: bigint('target_value', { mode: 'number' }).notNull(),
  walkAwayValue: bigint('walk_away_value', { mode: 'number' }).notNull(),

  weightBp: integer('weight_bp').notNull(),
  concessionBudget: bigint('concession_budget', { mode: 'number' }).notNull(),
  concessionUsed: bigint('concession_used', { mode: 'number' }).notNull().default(0),

  notes: text('notes'),

  version: integer('version').notNull().default(1),
  isCurrent: boolean('is_current').notNull().default(true),
  supersededAt: timestamp('superseded_at', { withTimezone: true }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('negotiation_issues_org_id_idx').on(t.orgId),
  negotiationIdx: index('negotiation_issues_negotiation_id_idx').on(t.negotiationId),
  // Referenced by concession_ledger.issueId via composite (id, orgId) FK.
  idOrgUnique: unique('negotiation_issues_id_org_id_key').on(t.id, t.orgId),
  negotiationOrgFk: foreignKey({
    columns: [t.negotiationId, t.orgId],
    foreignColumns: [negotiations.id, negotiations.orgId],
    name: 'negotiation_issues_negotiation_org_fk',
  }).onDelete('cascade'),
  versionUnique: unique('negotiation_issues_negotiation_id_issue_key_version_key')
    .on(t.negotiationId, t.issueKey, t.version),
  // Exactly one current version per issue per negotiation.
  oneCurrentPerIssue: uniqueIndex('negotiation_issues_one_current_per_issue_idx')
    .on(t.negotiationId, t.issueKey)
    .where(sql`${t.isCurrent}`),

  weightBpRange: check('negotiation_issues_weight_bp_range_ck', sql`${t.weightBp} between 0 and 10000`),
  valueScaleRange: check('negotiation_issues_value_scale_range_ck', sql`${t.valueScale} between 0 and 8`),
  concessionBudgetNonNegative: check('negotiation_issues_concession_budget_nonneg_ck', sql`${t.concessionBudget} >= 0`),
  concessionUsedWithinBudget: check(
    'negotiation_issues_concession_used_within_budget_ck',
    sql`${t.concessionUsed} >= 0 AND ${t.concessionUsed} <= ${t.concessionBudget}`,
  ),
  currencyRequiredForMoney: check(
    'negotiation_issues_currency_required_for_money_ck',
    sql`${t.valueKind} <> 'money' OR ${t.currency} IS NOT NULL`,
  ),
  // Enforces decision 1's semantic correctness at the row level: the
  // target must sit on the favorable side of the walk-away point given the
  // issue's direction. Cannot accidentally configure a floor that is more
  // generous than the target.
  targetOnFavorableSideOfFloor: check(
    'negotiation_issues_target_favorable_side_ck',
    sql`(${t.direction} = 'lower_is_better' AND ${t.targetValue} <= ${t.walkAwayValue})
        OR (${t.direction} = 'higher_is_better' AND ${t.targetValue} >= ${t.walkAwayValue})`,
  ),
}));

// ---------------------------------------------------------------------------
// messages — one row per turn. Replaces the legacy chat_history JSON blob.
//
// seq is a global (not per-negotiation) identity column: strictly
// monotonic, so it orders reliably within any negotiation subset without
// needing per-negotiation sequence bookkeeping. This is what the audit's
// §4.4 flagged as missing — messages could not be referenced or ordered
// reliably because the legacy blob had no message identity at all.
//
// isPending + the partial unique index below are the hard invariant: at
// most one pending bot message per negotiation, ever. negotiations.
// pendingReplyAt/pendingMessageId are a cache on top of this, not the
// source of truth.
// ---------------------------------------------------------------------------

export const messages = pgTable('messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  negotiationId: uuid('negotiation_id').notNull(),
  seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),

  role: messageRole('role').notNull(),
  authorUserId: uuid('author_user_id').references(() => users.id),
  authorSupplierContactId: uuid('author_supplier_contact_id'),

  content: text('content').notNull(),

  isPending: boolean('is_pending').notNull().default(false),
  visibleAt: timestamp('visible_at', { withTimezone: true }).notNull().defaultNow(),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('messages_org_id_idx').on(t.orgId),
  negotiationOrderIdx: index('messages_negotiation_id_visible_at_seq_idx')
    .on(t.negotiationId, t.visibleAt, t.seq),
  // Referenced by policy_decisions.triggerMessageId / renderedMessageId via
  // composite (id, orgId) FKs.
  idOrgUnique: unique('messages_id_org_id_key').on(t.id, t.orgId),
  negotiationOrgFk: foreignKey({
    columns: [t.negotiationId, t.orgId],
    foreignColumns: [negotiations.id, negotiations.orgId],
    name: 'messages_negotiation_org_fk',
  }).onDelete('cascade'),
  authorSupplierContactFk: foreignKey({
    columns: [t.authorSupplierContactId, t.orgId],
    foreignColumns: [supplierContacts.id, supplierContacts.orgId],
    name: 'messages_author_supplier_contact_org_fk',
  }),

  // The hard invariant: at most one pending bot message per negotiation.
  onePendingBotMessage: uniqueIndex('messages_one_pending_bot_message_idx')
    .on(t.negotiationId)
    .where(sql`${t.role} = 'bot' AND ${t.isPending}`),

  // Delay cap 180s (decision 3, raised from 90s with randomization so the
  // bot's mean response time is not reliably below the supplier's ~111s
  // average). A bug in delay computation cannot silently schedule a
  // message arbitrarily far into the future.
  botDelayCapped: check(
    'messages_bot_delay_capped_ck',
    sql`${t.role} <> 'bot' OR ${t.visibleAt} <= ${t.createdAt} + interval '180 seconds'`,
  ),
}));

// ---------------------------------------------------------------------------
// extractions — one LLM call, structured output, versioned. Read-only
// interpretation of a supplier's message; never writes negotiation state
// directly. rawResponse and promptVersion are non-negotiable: an
// extraction bug is invisible without them.
// ---------------------------------------------------------------------------

export const extractions = pgTable('extractions', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  negotiationId: uuid('negotiation_id').notNull(),
  sourceMessageId: uuid('source_message_id').notNull(),

  schemaVersion: integer('schema_version').notNull(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  promptVersion: text('prompt_version').notNull(),
  attempt: integer('attempt').notNull().default(1),
  status: extractionStatus('status').notNull().default('pending'),

  rawResponse: text('raw_response'),
  payload: jsonb('payload'),

  // Promoted out of payload for querying without unpacking jsonb.
  offeredPriceValue: bigint('offered_price_value', { mode: 'number' }),
  offeredPriceScale: smallint('offered_price_scale'),
  offeredPriceCurrency: char('offered_price_currency', { length: 3 }),
  stance: text('stance'),
  askedQuestion: boolean('asked_question'),

  errorMessage: text('error_message'),
  latencyMs: integer('latency_ms'),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('extractions_org_id_idx').on(t.orgId),
  negotiationIdx: index('extractions_negotiation_id_idx').on(t.negotiationId),
  // Referenced by policy_decisions.extractionId via composite (id, orgId) FK.
  idOrgUnique: unique('extractions_id_org_id_key').on(t.id, t.orgId),
  negotiationOrgFk: foreignKey({
    columns: [t.negotiationId, t.orgId],
    foreignColumns: [negotiations.id, negotiations.orgId],
    name: 'extractions_negotiation_org_fk',
  }).onDelete('cascade'),
  sourceMessageOrgFk: foreignKey({
    columns: [t.sourceMessageId, t.orgId],
    foreignColumns: [messages.id, messages.orgId],
    name: 'extractions_source_message_org_fk',
  }),
}));

// ---------------------------------------------------------------------------
// policy_decisions — where the negotiation actually happens
// (docs/NEGOTIATION-ENGINE.md §3). Deterministic code decides `move`;
// `rationale` and `rationaleCode` are written BY THAT CODE, never by an
// LLM — a decision record whose reasoning came from the model it is
// supposedly constraining would defeat the entire architecture.
//
// stateSnapshot must be complete enough to re-run the policy
// deterministically against it; that completeness is what makes "replay
// the 20 historical negotiations through each version" (NEGOTIATION-
// ENGINE.md's build-order section) a real capability rather than an
// aspiration.
// ---------------------------------------------------------------------------

export const policyDecisions = pgTable('policy_decisions', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  negotiationId: uuid('negotiation_id').notNull(),
  roundNumber: integer('round_number').notNull(),

  triggerMessageId: uuid('trigger_message_id'),
  extractionId: uuid('extraction_id'),
  renderedMessageId: uuid('rendered_message_id'),

  policyVersion: text('policy_version').notNull(),
  utilityFnVersion: text('utility_fn_version').notNull(),

  move: text('move').notNull(),
  stateSnapshot: jsonb('state_snapshot').notNull(),
  sanctionedValues: jsonb('sanctioned_values'),

  rationaleCode: text('rationale_code').notNull(),
  rationale: text('rationale').notNull(),

  ourPackageUtilityBp: integer('our_package_utility_bp'),
  supplierPackageUtilityBp: integer('supplier_package_utility_bp'),
  acceptanceThresholdBp: integer('acceptance_threshold_bp'),

  floorCheckPassed: boolean('floor_check_passed').notNull().default(true),
  floorCheckDetail: jsonb('floor_check_detail'),

  chosenDelaySeconds: integer('chosen_delay_seconds'),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('policy_decisions_org_id_idx').on(t.orgId),
  negotiationIdx: index('policy_decisions_negotiation_id_round_number_idx').on(t.negotiationId, t.roundNumber),
  // Referenced by message_renditions.policyDecisionId and
  // concession_ledger.policyDecisionId via composite (id, orgId) FKs.
  idOrgUnique: unique('policy_decisions_id_org_id_key').on(t.id, t.orgId),

  negotiationOrgFk: foreignKey({
    columns: [t.negotiationId, t.orgId],
    foreignColumns: [negotiations.id, negotiations.orgId],
    name: 'policy_decisions_negotiation_org_fk',
  }).onDelete('cascade'),
  triggerMessageOrgFk: foreignKey({
    columns: [t.triggerMessageId, t.orgId],
    foreignColumns: [messages.id, messages.orgId],
    name: 'policy_decisions_trigger_message_org_fk',
  }),
  renderedMessageOrgFk: foreignKey({
    columns: [t.renderedMessageId, t.orgId],
    foreignColumns: [messages.id, messages.orgId],
    name: 'policy_decisions_rendered_message_org_fk',
  }),
  extractionOrgFk: foreignKey({
    columns: [t.extractionId, t.orgId],
    foreignColumns: [extractions.id, extractions.orgId],
    name: 'policy_decisions_extraction_org_fk',
  }),

  delaySecondsRange: check('policy_decisions_delay_seconds_range_ck', sql`${t.chosenDelaySeconds} is null or ${t.chosenDelaySeconds} between 0 and 180`),
}));

// ---------------------------------------------------------------------------
// message_renditions — every rendering attempt, including the ones
// validation rejected. Not in the originally-named table list; added
// because without it there is no way to answer "why did the bot say that"
// or "how often does validation actually fire" — the rejected texts and
// the reason they were killed are the highest-value debugging data the
// rendering step produces, and storing only the final message throws them
// away permanently. Declared after policy_decisions (not alongside
// messages, where it would read more naturally) because its composite FK
// needs policyDecisions.id/orgId to already be an initialized JS binding —
// this is a genuine ordering requirement, not a stylistic choice.
// ---------------------------------------------------------------------------

export const messageRenditions = pgTable('message_renditions', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  policyDecisionId: uuid('policy_decision_id').notNull(),

  attempt: integer('attempt').notNull(),
  text: text('text').notNull(),
  verdict: renditionVerdict('verdict').notNull(),
  rejectionReasons: jsonb('rejection_reasons'),

  provider: text('provider').notNull(),
  model: text('model').notNull(),
  promptVersion: text('prompt_version').notNull(),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('message_renditions_org_id_idx').on(t.orgId),
  policyDecisionOrgFk: foreignKey({
    columns: [t.policyDecisionId, t.orgId],
    foreignColumns: [policyDecisions.id, policyDecisions.orgId],
    name: 'message_renditions_policy_decision_org_fk',
  }).onDelete('cascade'),
  attemptRange: check('message_renditions_attempt_range_ck', sql`${t.attempt} between 1 and 3`),
  attemptUnique: unique('message_renditions_policy_decision_id_attempt_key')
    .on(t.policyDecisionId, t.attempt),
}));

// ---------------------------------------------------------------------------
// concession_ledger — the single most valuable structure in the schema per
// docs/NEGOTIATION-ENGINE.md §2: what let a human negotiator say "we moved
// on payment terms twice and haven't seen movement from you" is knowing,
// in a queryable form, every concession made and what was received for it.
// Append-only.
// ---------------------------------------------------------------------------

export const concessionLedger = pgTable('concession_ledger', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  negotiationId: uuid('negotiation_id').notNull(),
  roundNumber: integer('round_number').notNull(),

  issueId: uuid('issue_id').notNull(),
  policyDecisionId: uuid('policy_decision_id').notNull(),

  direction: concessionDirection('direction').notNull(),
  fromValue: bigint('from_value', { mode: 'number' }).notNull(),
  toValue: bigint('to_value', { mode: 'number' }).notNull(),
  magnitude: bigint('magnitude', { mode: 'number' }).notNull(),
  magnitudeBpOfBudget: integer('magnitude_bp_of_budget').notNull(),

  pairedAsk: jsonb('paired_ask'),
  reciprocatedById: uuid('reciprocated_by_id'),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('concession_ledger_org_id_idx').on(t.orgId),
  negotiationIdx: index('concession_ledger_negotiation_id_round_number_idx').on(t.negotiationId, t.roundNumber),
  issueIdx: index('concession_ledger_issue_id_idx').on(t.issueId),

  negotiationOrgFk: foreignKey({
    columns: [t.negotiationId, t.orgId],
    foreignColumns: [negotiations.id, negotiations.orgId],
    name: 'concession_ledger_negotiation_org_fk',
  }).onDelete('restrict'),
  issueOrgFk: foreignKey({
    columns: [t.issueId, t.orgId],
    foreignColumns: [negotiationIssues.id, negotiationIssues.orgId],
    name: 'concession_ledger_issue_org_fk',
  }).onDelete('restrict'),
  policyDecisionOrgFk: foreignKey({
    columns: [t.policyDecisionId, t.orgId],
    foreignColumns: [policyDecisions.id, policyDecisions.orgId],
    name: 'concession_ledger_policy_decision_org_fk',
  }).onDelete('restrict'),
  reciprocatedByFk: foreignKey({
    columns: [t.reciprocatedById],
    foreignColumns: [t.id],
    name: 'concession_ledger_reciprocated_by_self_fk',
  }),

  magnitudeNonNegative: check('concession_ledger_magnitude_nonneg_ck', sql`${t.magnitude} >= 0`),
}));

// ---------------------------------------------------------------------------
// supplier_access_tokens — the invite link + 6-digit code
// (docs/DECISION-supplier-access.md, decision 3).
//
// The link (GET on the token) must be INERT: nothing here is consumed,
// incremented, or marked used by a bare lookup. Corporate mail scanners
// click every link in every inbound email; if GET touched codeAttempts or
// firstUsedAt, the supplier would be locked out before a human ever saw
// the message. Consumption happens only on POST of the 6-digit code,
// against codeAttempts / codeLockedUntil / codeConsumedAt.
//
// The code is hashed at rest (codeHash), expires in 10 minutes
// (codeExpiresAt), single-use (codeConsumedAt), and lockout is time-boxed
// (codeLockedUntil) rather than permanent — a permanent lockout is a DoS a
// forwarded link hands to anyone who wants to grief the legitimate
// supplier. Resend is rate-limited via resendCount/lastResentAt (same
// code, same 10-minute window); reissue is a new token row entirely,
// linked via reissuedFromId, and is the buyer-facing "reissue access"
// action.
// ---------------------------------------------------------------------------

export const supplierAccessTokens = pgTable('supplier_access_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  negotiationId: uuid('negotiation_id').notNull(),
  supplierContactId: uuid('supplier_contact_id').notNull(),

  tokenHash: text('token_hash').notNull(),
  tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  reissuedFromId: uuid('reissued_from_id'),

  codeHash: text('code_hash').notNull(),
  codeExpiresAt: timestamp('code_expires_at', { withTimezone: true }).notNull(),
  codeAttempts: integer('code_attempts').notNull().default(0),
  codeLockedUntil: timestamp('code_locked_until', { withTimezone: true }),
  codeConsumedAt: timestamp('code_consumed_at', { withTimezone: true }),
  resendCount: integer('resend_count').notNull().default(0),
  lastResentAt: timestamp('last_resent_at', { withTimezone: true }),

  emailStatus: emailDeliveryStatus('email_status').notNull().default('queued'),
  emailProviderMessageId: text('email_provider_message_id'),
  emailSentAt: timestamp('email_sent_at', { withTimezone: true }),
  emailDeliveredAt: timestamp('email_delivered_at', { withTimezone: true }),
  emailOpenedAt: timestamp('email_opened_at', { withTimezone: true }),

  firstUsedAt: timestamp('first_used_at', { withTimezone: true }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('supplier_access_tokens_org_id_idx').on(t.orgId),
  negotiationIdx: index('supplier_access_tokens_negotiation_id_idx').on(t.negotiationId),
  // Referenced by supplier_sessions.accessTokenId via composite (id, orgId) FK.
  idOrgUnique: unique('supplier_access_tokens_id_org_id_key').on(t.id, t.orgId),
  tokenHashUnique: unique('supplier_access_tokens_token_hash_key').on(t.tokenHash),

  negotiationOrgFk: foreignKey({
    columns: [t.negotiationId, t.orgId],
    foreignColumns: [negotiations.id, negotiations.orgId],
    name: 'supplier_access_tokens_negotiation_org_fk',
  }).onDelete('cascade'),
  supplierContactOrgFk: foreignKey({
    columns: [t.supplierContactId, t.orgId],
    foreignColumns: [supplierContacts.id, supplierContacts.orgId],
    name: 'supplier_access_tokens_supplier_contact_org_fk',
  }),
  reissuedFromFk: foreignKey({
    columns: [t.reissuedFromId],
    foreignColumns: [t.id],
    name: 'supplier_access_tokens_reissued_from_self_fk',
  }),

  codeAttemptsNonNegative: check('supplier_access_tokens_code_attempts_nonneg_ck', sql`${t.codeAttempts} >= 0`),
}));

// ---------------------------------------------------------------------------
// supplier_sessions — the durable session a consumed code is exchanged
// for. The code is single-use; this is what "single-use" is single-use
// *of* — session lasts the negotiation, refreshed via lastSeenAt.
// ---------------------------------------------------------------------------

export const supplierSessions = pgTable('supplier_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  negotiationId: uuid('negotiation_id').notNull(),
  supplierContactId: uuid('supplier_contact_id').notNull(),
  accessTokenId: uuid('access_token_id').notNull(),

  sessionTokenHash: text('session_token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('supplier_sessions_org_id_idx').on(t.orgId),
  negotiationIdx: index('supplier_sessions_negotiation_id_idx').on(t.negotiationId),
  sessionTokenHashUnique: unique('supplier_sessions_session_token_hash_key').on(t.sessionTokenHash),

  negotiationOrgFk: foreignKey({
    columns: [t.negotiationId, t.orgId],
    foreignColumns: [negotiations.id, negotiations.orgId],
    name: 'supplier_sessions_negotiation_org_fk',
  }).onDelete('cascade'),
  supplierContactOrgFk: foreignKey({
    columns: [t.supplierContactId, t.orgId],
    foreignColumns: [supplierContacts.id, supplierContacts.orgId],
    name: 'supplier_sessions_supplier_contact_org_fk',
  }),
  accessTokenOrgFk: foreignKey({
    columns: [t.accessTokenId, t.orgId],
    foreignColumns: [supplierAccessTokens.id, supplierAccessTokens.orgId],
    name: 'supplier_sessions_access_token_org_fk',
  }).onDelete('cascade'),
}));

// ---------------------------------------------------------------------------
// subscriptions — one per org.
// ---------------------------------------------------------------------------

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  planKey: text('plan_key').notNull(),
  status: subscriptionStatus('status').notNull().default('trialing'),
  provider: text('provider').notNull(),
  providerCustomerId: text('provider_customer_id'),
  providerSubscriptionId: text('provider_subscription_id'),
  currentPeriodStart: timestamp('current_period_start', { withTimezone: true }),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  seats: integer('seats').notNull().default(1),
  cancelAt: timestamp('cancel_at', { withTimezone: true }),
  canceledAt: timestamp('canceled_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgUnique: unique('subscriptions_org_id_key').on(t.orgId),
}));

// ---------------------------------------------------------------------------
// usage_events — append-only, one row per billable LLM call. The basis for
// metered billing (docs/AUDIT.md §3.4): a call that skips this table is a
// revenue bug. `purpose` is plain text, not an enum — extraction, render,
// validation regeneration, and connection-test calls all belong here and
// the set will grow as the policy engine adds call types.
//
// costMicros (millionths of the billing currency) is a deliberate
// departure from integer-minor-units: a single extraction or render call
// costs a fraction of a cent, and minor units round every row to zero,
// which makes the metering this table exists for silently sum to nothing.
// ---------------------------------------------------------------------------

export const usageEvents = pgTable('usage_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),
  negotiationId: uuid('negotiation_id').references(() => negotiations.id),
  policyDecisionId: uuid('policy_decision_id').references(() => policyDecisions.id),

  purpose: text('purpose').notNull(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),

  promptTokens: integer('prompt_tokens'),
  completionTokens: integer('completion_tokens'),
  costMicros: bigint('cost_micros', { mode: 'number' }).notNull().default(0),
  costCurrency: char('cost_currency', { length: 3 }).notNull().default('USD'),

  keySource: keySource('key_source').notNull(),
  latencyMs: integer('latency_ms'),
  status: text('status').notNull(),
  errorCode: text('error_code'),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('usage_events_org_id_created_at_idx').on(t.orgId, t.createdAt),
  negotiationIdx: index('usage_events_negotiation_id_idx').on(t.negotiationId),
  purposeIdx: index('usage_events_purpose_idx').on(t.purpose),
  costMicrosNonNegative: check('usage_events_cost_micros_nonneg_ck', sql`${t.costMicros} >= 0`),
}));

// ---------------------------------------------------------------------------
// audit_log — who did what, when. Append-only; no route ever issues an
// UPDATE against this table (enforced by the immutability trigger in
// drizzle/0001_policies.sql, not just by convention).
// ---------------------------------------------------------------------------

export const auditLog = pgTable('audit_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'restrict' }),

  actorType: actorType('actor_type').notNull(),
  actorUserId: uuid('actor_user_id').references(() => users.id),
  actorSupplierContactId: uuid('actor_supplier_contact_id').references(() => supplierContacts.id),

  action: text('action').notNull(),
  targetType: text('target_type').notNull(),
  targetId: uuid('target_id'),

  before: jsonb('before'),
  after: jsonb('after'),

  ip: text('ip'),
  userAgent: text('user_agent'),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdx: index('audit_log_org_id_created_at_idx').on(t.orgId, t.createdAt),
  targetIdx: index('audit_log_target_type_target_id_idx').on(t.targetType, t.targetId),
}));
