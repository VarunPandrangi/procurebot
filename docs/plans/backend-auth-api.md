# Backend auth + API layer

## Context

The schema landed last session (`db/schema.js`, migrations `0000`/`0001`, `db/client.js`, RLS
backstop, tenant-isolation tests). **There is no application layer above it at all** — no
`express`, no routes, no auth, no sessions. `apps/api/server.js` is still the byte-identical
legacy CommonJS file the audit describes: unauthenticated sockets, `dashboard_code` as a
credential, plaintext LLM keys in responses.

This builds the whole request layer on top of the existing schema: buyer auth, supplier
token access, CRUD routes, authenticated sockets, email, and the tests that prove a
customer cannot see another customer's negotiations. Nothing in the negotiation *engine*
(extraction / policy / rendering) is in scope — that is `docs/NEGOTIATION-ENGINE.md`'s
build order, and it sits on top of this.

Three constraints shape every decision below:

- `org_id` is resolved from the session, never from a payload. `req.ctx` is the only source.
- Another org's record is **404**, never 403.
- A GET on a supplier link must change nothing — corporate mail scanners click every link.

### Two facts found during exploration that change the shape of the work

1. **The schema has no buyer-side session storage.** No `user_sessions`, no
   `email_verification_tokens`, no `magic_link_tokens`, no invites table. Migration `0002`
   comes before any auth code.
2. **`db/client.js` has no path to a query that doesn't already know an `orgId`** — by
   design. But login-by-email, session lookup, supplier-token lookup, invite acceptance,
   and the Resend delivery webhook all need to *find* the org before they have one. This is
   the single largest design question here; §2 resolves it.

### Decisions taken with you

- Deps: `express@5`, `cookie-parser`, `socket.io`, `@node-rs/argon2` (prebuilt N-API
  binaries; the classic `argon2` needs node-gyp), `resend`; dev `supertest`,
  `socket.io-client`.
- Database: you start Docker Desktop; I run `docker start procurebot-pg` (the container
  exists, stopped, with its data — no re-migrate or password reset needed) and apply `0002`.
- Invites: a separate `org_invites` table, not shell users.
- `DELETE /negotiations/:id` is a soft delete. `concession_ledger` is `ON DELETE RESTRICT`,
  and a system holding other companies' commercial terms should not destroy its own audit
  trail.

---

## 1 · Migration `0002`

New tables. Each documents its RLS decision in the migration the way `0001` documents why
`users` has none.

| Table | RLS | Notes |
|---|---|---|
| `user_sessions` | none | `userId`, `activeOrgId`, `sessionTokenHash` (unique), `expiresAt`, `lastSeenAt`, `revokedAt`, `ip`, `userAgent`. Must be readable before any org context exists, exactly like `users`. |
| `email_verification_tokens` | none | `userId`, `tokenHash` unique, `expiresAt`, `consumedAt`. Not org-scoped. |
| `magic_link_tokens` | none | Keyed on **`email`**, not `userId`, so the same table serves login and passwordless signup (a user row must not exist before a company name does — see §3). |
| `org_invites` | yes, tenant | `orgId`, `email`, `role`, `tokenHash` unique, `invitedByUserId`, `expiresAt`, `acceptedAt`, `acceptedByUserId`, `revokedAt`, plus the same `email_status`/`email_provider_message_id`/`email_sent_at`/`email_delivered_at` columns `supplier_access_tokens` already carries. Partial unique index on `(org_id, email)` where not accepted and not revoked. Needs explicit `ENABLE` **and** `FORCE ROW LEVEL SECURITY` — `0001`'s `ALTER DEFAULT PRIVILEGES` grants the app role access to new tables automatically, so a table that gets the grant but not FORCE is readable from any org context. |

Plus `ALTER TABLE negotiations ADD COLUMN deleted_at timestamptz` for the soft delete, and
a partial index on `(org_id, status)` where `deleted_at is null`.

### The lookup policies — the important part of this migration

`supplier_access_tokens`, `supplier_sessions`, and `org_invites` are all RLS-protected on
`app.org_id`, but every one of them must be found *by a caller who has no org context yet*.
`procurebot_app` is `NOBYPASSRLS`, so an unscoped select returns zero rows.

Add one **SELECT-only** permissive policy per table, keyed on a distinct GUC that only
`db/client.js` ever sets:

```sql
CREATE POLICY "lookup_by_token_hash" ON "supplier_access_tokens" FOR SELECT
  USING ("token_hash" = NULLIF(current_setting('app.lookup_token_hash', true), ''));
```

…and the equivalents on `supplier_sessions` (`session_token_hash`) and `org_invites`
(`token_hash`). The Resend webhook needs **two** more, both keyed on
`email_provider_message_id` — one on `supplier_access_tokens`, one on `org_invites` — since
delivery events land against either table depending on what kind of email was sent.

Why this is safe, and why it is better than the alternatives:

- Each policy exposes **at most one row**, and only to a caller who already possesses the
  secret that identifies it. Knowledge of the token *is* the authorization.
- It is SELECT-only. Every write still goes through `withOrgContext(orgId, …)` under the
  ordinary `tenant_isolation` policy, with `org_id` read from the row the database returned.
- The rejected alternative was putting `orgId` inside a signed token the supplier carries.
  That works cryptographically but it means `orgId` arrives in a request, and the rule in
  `CLAUDE.md` is worth keeping literal: the org comes from the database row, full stop.
- `NULLIF(…, '')` for the same reason `0001` uses it — a touched-then-cleared custom GUC
  settles to empty string, not NULL, on a pooled connection.

Verify after migrating (do not assume): `0001`'s `ALTER DEFAULT PRIVILEGES` covers tables
created later **by the same role**. Confirm `procurebot_app` can actually reach the `0002`
tables before writing code against them.

## 2 · `db/client.js` — the narrow widening

Two additions, both documented in the file header at the length that file already uses.

**`withIdentityContext(fn)`** — a transaction handle with no org context set. Safe by
construction rather than by discipline: RLS means every tenant-scoped table returns zero
rows through it, so misuse fails closed. Permitted only for `users`, `user_sessions`,
`email_verification_tokens`, `magic_link_tokens`. A test asserts that selecting
`negotiations` through it returns 0 rows — that assertion is what makes the comment true.

**Four `lookup*` functions**, one per policy above:
`lookupSupplierAccessToken(tokenHash)`, `lookupSupplierSession(sessionTokenHash)`,
`lookupOrgInvite(tokenHash)`, `lookupEmailTarget(providerMessageId)`. Each sets its GUC,
selects the minimum (`id`, `orgId`, `negotiationId`, `supplierContactId`, expiry/revocation
columns), and returns. **None of them do any work beyond resolving the org** — callers
immediately hand off to `withOrgContext(row.orgId, …)`.

## 3 · Buyer auth

`services/auth/` — password hashing (`@node-rs/argon2`, argon2id, explicit
memory/time/parallelism constants), session issue/rotate/revoke, token generation
(`randomBytes(32)`, base64url, SHA-256 at rest — never the raw value in the database).

| Route | Behaviour |
|---|---|
| `POST /api/auth/signup` | `{ email, password, companyName }`. One transaction via `withNewOrganization`: org → membership(`owner`) → user. Session cookie set. Verification email queued. **Three fields, one screen sequence, one org guaranteed.** |
| `POST /api/auth/login` | Argon2 verify. Identical `INVALID_CREDENTIALS` whether or not the email exists. **Rejects `passwordHash === null` before calling argon2** — the column is nullable by design (magic-link users, imported legacy users) and verifying against null throws, which would be a 500 on a public endpoint. |
| `POST /api/auth/magic/request` | `{ email }` → always `202`, no user enumeration. Token row keyed on email. |
| `POST /api/auth/magic/consume` | `{ token, companyName? }`. Known email → session. Unknown email → `companyName` required, then user+org+membership+session in one transaction. This is why `magic_link_tokens` is keyed on email: a user must never exist without an org. |
| `POST /api/auth/logout` | Revokes the row, clears the cookie. |
| `GET /api/auth/me` | `{ user, org, role, emailVerified }`. |
| `POST /api/auth/verify-email/{resend,confirm}` | Deferred verification. |

**Cookies**: `pb_session`, `httpOnly`, `sameSite=lax`, `path=/`, `secure` when
`NODE_ENV === 'production'` (plain http in dev would silently drop an always-secure cookie;
the test pins this conditional so it cannot drift). Nothing in `localStorage`, ever.

**Session fixation**: login and magic-link consumption always **insert a new session row and
revoke any session presented on the request**. A pre-login cookie value is never promoted.

**Verification gate**: `requireVerifiedEmail` returns `403 EMAIL_NOT_VERIFIED` on exactly
two operations — creating an invite, and `POST /negotiations/:id/send`. Everything else is
reachable unverified, per `docs/DESIGN-PRINCIPLES.md`.

**Rate limiting** on login / magic-link / verification-resend: in-memory fixed-window
limiter in `lib/rateLimit.js`, with a comment stating plainly that it is per-process and
needs Redis before a second instance runs. The supplier-side limits (§5) are DB-backed and
survive restarts, because those are the ones that matter.

## 4 · Middleware and `req.ctx`

`middleware/buyerSession.js` resolves cookie → `user_sessions` → membership role for
`activeOrgId`, then sets:

```js
req.ctx = { userId, orgId, role, emailVerified };
req.withOrg = (fn) => withOrgContext(req.ctx.orgId, fn);
```

**One deliberate deviation from the brief**, stated because it matters: the middleware
resolves `req.ctx` and *binds* the org-scoped transaction opener, but does not hold a
transaction open for the request's lifetime. `withOrgContext` occupies a pooled connection
for its callback's duration; a request-long transaction spanning an email send or an LLM
call exhausts `max: 10` under trivial load. Each handler wraps its own unit of work in
`req.withOrg(...)`. Handlers still read tenancy from `req.ctx` and nowhere else, which is
the property the rule exists to protect.

`middleware/supplierSession.js` does the same for `pb_supplier_session` →
`req.ctx = { negotiationId, orgId, supplierContactId }`.

Also: `requireRole('owner', 'admin')`, and an Origin/Referer check on state-changing
methods (cheap defense-in-depth behind `sameSite=lax`).

## 5 · Supplier access

`GET /api/supplier/access/:token` is **completely inert**. It resolves the token, and
returns the org name, the item name, and whether a code has already been sent. It writes
**nothing** — not `firstUsedAt` (that belongs on code submission), not `codeAttempts`, not
`emailStatus`. The test snapshots every mutable column before and after.

`POST /api/supplier/access/:token/code` — `{ code }`. Inside one `withOrgContext`
transaction on the row's org:

- locked (`codeLockedUntil > now`) → `423 CODE_LOCKED` with a retry-after
- expired / consumed / revoked / negotiation closed → `410 CODE_EXPIRED`
- mismatch → increment `codeAttempts`; at 5, set `codeLockedUntil = now + 15 min` and reset
  attempts. **Time-boxed, never permanent** — a permanent lockout is a DoS that a forwarded
  link hands to anyone who wants to grief the legitimate supplier.
- match → set `codeConsumedAt`, `firstUsedAt`, create `supplier_sessions` row, set cookie
  `pb_supplier_session`, expiring with the negotiation.

The supplier cookie is set with **`path=/`, not `path=/api/supplier`**. The narrower path
looks tidier and silently breaks the socket handshake: socket.io connects to `/socket.io/…`,
so a cookie scoped to `/api/supplier` is never sent, every supplier socket fails auth, and
nothing reveals it until §8 is written. The distinct cookie name already provides the
separation the path was reaching for.

`POST /api/supplier/access/:token/resend` — same code, same 10-minute window,
`resendCount` / `lastResentAt` enforce max 3 per hour.

`POST /api/negotiations/:id/reissue-access` (buyer, owner/admin) — revokes the current
token and inserts a new row with `reissuedFromId` set, then emails the new link.

**The supplier routes take no `negotiationId` and no `orgId` parameter anywhere.** There is
no `:id` in the path and no id in the body. `GET /api/supplier/negotiation` reads
`req.ctx.negotiationId`. That is the structural form of "supplier-supplied orgId is ignored
entirely" — there is no code path in which it could be read, so the test asserting it is
ignored is testing a shape, not a filter.

## 6 · Routes

Buyer routes in `routes/buyer/`, supplier routes in `routes/supplier/`, separate middleware,
**no shared handler**. Business logic in `services/`, queries in `db/queries/`.

Buyer: `auth.js`, `org.js` (org, members, invites, seat check against
`packages/shared/plans.js`), `invites.js` (unauthenticated token accept — `GET` is inert
here too), `negotiations.js` (list / create / get / **put** / patch / soft-delete / send /
close / reissue-access), `issues.js` (put and patch both insert a **new version** and flip
the prior row's `isCurrent` — the `0001` trigger rejects mutating a retired row),
`messages.js` (put / patch / delete apply to buyer-authored messages only; supplier and bot
turns are immutable and return `409 MESSAGE_IMMUTABLE`).

**PUT is implemented, not skipped.** Express answers an unmatched method with 404, which is
byte-identical to "that record belongs to another org" — so a 404-matrix cell for a verb
that has no route passes while testing nothing. Every resource in the matrix carries a real
PUT, and §11's control runs the identical `{resource} × {verb}` product so a missing route
fails the control rather than greening the matrix.

`POST /negotiations` must also **upsert the `supplier_contacts` row** in the same
transaction — `negotiations.supplierContactId` is NOT NULL and `supplier_contacts`
`companyName` is NOT NULL, while the wizard's step 1 collects only a supplier email. Upsert
on the existing `unique(org_id, email)`; `companyName` comes from the buyer-supplied field,
falling back to the email domain. `deadlineAt` and `plannedRounds` are NOT NULL but step 3
is skippable, so their defaults live in `packages/shared` alongside the plan limits, never
inline in a route.

Supplier: `access.js`, `negotiation.js` (get, list messages, post message).

Errors: `lib/errors.js` with `AppError(code, message, status)`, a `notFound()` helper, and
a terminal error middleware emitting `{ error: { code, message } }`. **A write verb that
affects zero rows returns 404** — under RLS plus an explicit `org_id` predicate, "zero rows
updated" and "belongs to another org" are the same observation, and 404 is the answer to
both. Zod schemas in `schemas/`, validated at every boundary.

Schema traps to honour: closing must set `status='closed'` **and** `outcomeReason` together
(`outcomeReasonOnlyWhenClosed` is a CHECK), and must clear `pendingMessageId` first
(`noPendingWhileClosed`).

## 7 · Audience-scoped visibility

One query function, `db/queries/messages.js#listMessagesForAudience(tx, { orgId,
negotiationId, audience })`. Buyer and supplier route files do not share a *handler*, but
they must share this *predicate* — duplicating it is exactly how the two audiences silently
drift into leaking a pending reply.

- `supplier`: `visible_at <= now() AND NOT (role = 'bot' AND is_pending)`
- `buyer`: everything, plus `negotiations.pendingReplyAt` for the countdown

## 8 · Socket.io

`sockets/index.js`. `io.use()` runs the **same** resolution as HTTP against
`socket.handshake.headers.cookie` — buyer session or supplier session. A socket that fails
gets `next(new Error('UNAUTHENTICATED'))` and is disconnected, not degraded.

Rooms are derived server-side and are **per audience**: `neg:<id>:buyer` and
`neg:<id>:supplier`. A supplier's room comes from `req.ctx.negotiationId` with no client
input at all; a buyer joins only after a Zod-validated payload and a scoped query confirms
the negotiation is in `ctx.orgId`. Two rooms rather than one filtered emit is what makes the
pending-reply leak structurally impossible rather than a conditional someone can delete.

Every inbound payload is Zod-validated; a payload that fails is dropped with an error ack.

## 9 · Email

`services/email/index.js` chooses a transport: Resend when `RESEND_API_KEY` is present, a
console transport otherwise (it is not in `.env`, so dev and CI must work without it).
Templates: `verify-email`, `teammate-invite`, `supplier-negotiation-invite`, `supplier-code`,
`negotiation-concluded`.

The supplier invite reads as though it came from the buying company — `From: "<Org Name> via
ProcureBot"`, `Reply-To` the buyer, subject and body in the buyer's voice, no vendor
marketing. Never log recipient addresses or negotiation content.

`POST /api/webhooks/resend` verifies the Svix signature, resolves the target via
`lookupEmailTarget(providerMessageId)`, then updates `emailStatus` inside
`withOrgContext(orgId, …)`.

## 10 · `packages/shared/plans.js`

`packages/` is currently an empty directory. Add `packages/shared/package.json`
(`@procurebot/shared`, ESM) and `plans.js` holding seats, negotiations per month, and
feature flags per plan key. The invite route reads its seat limit from here. Per `CLAUDE.md`,
no quota, seat count, or feature flag is written anywhere else.

## 11 · Tests

`vitest` + `supertest` against the real dev Postgres.

**Isolation tests ship in the same commit as the routes they cover**, not batched at the
end. `.claude/rules/tenant-isolation.md` is explicit that the org-A-gets-404 test "is not
optional and not a follow-up task", and tests-at-the-end is also the part most likely to be
truncated if the session runs long.

1. **`routes-tenant-isolation.test.js`** — *ships with commit 7*. Table-driven over
   `{negotiations, issues, messages} × {GET, PUT, PATCH, DELETE}`: org A's session against
   org B's ids, **404 on every cell**. The control loops the *same* product with org A's own
   ids and asserts a non-404, so a verb with no route, or a handler that 404s
   unconditionally, fails the control instead of quietly passing the matrix.
2. **`supplier-access.test.js`** — *ships with commit 8*. A token reaches exactly one
   negotiation and 404s on every other; `orgId`/`negotiationId` in a body or query is
   ignored; **GET is inert** (snapshot `codeAttempts`, `codeConsumedAt`, `firstUsedAt`,
   `resendCount`, `lastResentAt`, `emailStatus`, `revokedAt` before/after and assert
   equality); lockout is time-boxed; resend is capped.
3. **`auth-session.test.js`** — cookie flags (`httpOnly`, `sameSite=lax`, `secure` under a
   production env); **session fixation** (a pre-login cookie is not promoted — new row
   issued, old revoked); logout revokes server-side, not just client-side.
4. **`concurrency.test.js`** — many interleaved authenticated requests from two orgs against
   the shared pool; no response ever contains the other org's data.
5. **`socket-auth.test.js`** — no cookie → disconnected; a buyer's `join` for another org's
   negotiation → rejected; a pending bot message reaches the buyer room and **not** the
   supplier room.
6. The existing `tenant-isolation.test.js` keeps passing unchanged, plus one new assertion
   there: a `negotiations` select through `withIdentityContext` returns zero rows.

## 12 · Boot

Rewrite `server.js` as ESM: express 5, `cookie-parser`, CORS with credentials for the web
origin, routes, terminal error handler, socket.io sharing the http server. `GET /api/health`
returns `{ status: 'ok' }` and **not** `NODE_ENV` (audit route #2). Delete `routes/chat.js`
(0 bytes), `routes/negotiation.js`, and `models/Negotiation.js`. Add the missing
`"dev": "node --watch server.js"` script — root `npm run dev:api` calls a script that does
not currently exist, and `node --watch` avoids adding nodemon.

`services/llmService.js` and `utils/pdfGenerator.js` are left untouched; they belong to the
negotiation-engine work, not this layer.

---

## Commits — one concern each

1. `chore: add backend deps and packages/shared/plans.js`
2. `feat(db): migration 0002 — sessions, verification, invites, lookup policies`
3. `feat(db): identity context and narrow token lookups in client.js`
4. `feat(api): errors, zod schemas, buyer auth routes`
5. `feat(api): buyer session middleware, org members and invites`
6. `feat(api): supplier access — inert GET, code exchange, rate limits, reissue`
7. `feat(api): buyer negotiation, issue and message routes` — **with the 404 matrix**
8. `feat(api): supplier routes and audience-scoped message query` — **with the supplier-access suite**
9. `feat(api): socket.io handshake auth and audience rooms`
10. `feat(api): email service, templates, Resend webhook`
11. `test(api): sessions, cookie flags, concurrency, socket auth`
12. `chore(api): replace legacy server.js and delete dead files`

The plan file is copied to `docs/plans/backend-auth-api.md` and committed first, per
`CLAUDE.md` — this session will compact.

## Verification

Run, not assumed:

```bash
docker start procurebot-pg
```

Then, from `apps/api`: `npm run db:migrate` (confirm `0002` applies and `procurebot_app`
can reach the new tables), `npm test` (all suites green — the six above plus the existing
isolation suite), and `npm run dev:api` from the root, followed by an actual request to
`GET /api/health` plus a live signup → login → create negotiation → supplier link → code →
supplier message round trip against the running server.

I will report exactly which of those I ran and what came back, and separately name anything
I could not exercise — Resend delivery against a real inbox is the obvious one, since there
is no API key in `.env`; that path will be verified through the console transport and the
webhook handler through a synthetic payload.
