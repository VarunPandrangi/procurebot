# Frontend: Vite migration + the full buyer/supplier UI

## Context

The negotiation engine is wired live (`apps/api/services/botTurn.js`). It now produces
three states the buyer must be able to see and act on — a **pending bot reply** with a
delay of up to 180s, **needs_review** when the bot stopped and wants a human, and
**walked_away** as an outcome distinct from concluded. None of them have a UI. There is
no working frontend at all.

The goal is a buyer console that reads like a trading terminal — dense, numeric, quiet —
and a supplier view that is nothing but the conversation.

---

## What is actually on disk (three corrections to the brief)

**1. There is no CRA app to migrate.** `apps/web/` contains only `CLAUDE.md`, `public/`
and `src/`. There is **no `package.json`**, so `apps/web` is not a resolvable npm
workspace and `npm run dev:web` fails today. No React, react-dom, react-router or
react-scripts is installed anywhere. `apps/web/src` is byte-identical to
`_legacy/procurebot-frontend/`. So "remove react-scripts" is moot — this is authoring a
Vite app from scratch around salvaged CSS.

**2. `apps/web/CLAUDE.md` describes the target, not reality.** It already claims Vite,
`src/lib/api.js`, a `useAuth` hook and `.jsx` files. None exist.

**3. The CSS split is not what it looks like.** 4,172 lines total, but:

| File | Lines | Verdict |
|---|---|---|
| `src/theme.css` | 132 | **The real asset.** Apple palette, zero purple, full light/dark parity. Keep and extend. |
| `src/App.css` | 540 | Mostly good — `.card` is correctly borderless, `.btn`, `.heading-*`. Keep. |
| `src/index.css` | 444 | Mixed. Contains dead indigo `#6366f1` / `#4338ca` / `#4f46e5` (banned). Purge those, keep the rest. |
| 4 legacy page CSS files | 2,863 | Delete with their pages. |

The legacy pages are unusable regardless of styling: `BuyerDashboard` authenticates with
`dashboard_code`, `NegotiationWizard` posts a raw LLM key inside `target_details`, and
`NegotiationChat` opens an unauthenticated per-component socket emitting `joinNegotiation`
(the server expects `join_negotiation` and rejects unauthenticated handshakes).

**The existing page CSS fails the banned list I am being asked to enforce**: 4px coloured
left-border strips (`Toast.css`, `.supplier-card::before`), blue→green gradients
(9 places), emoji section markers (`⚠️`, `📦`), all-caps labels, cards nested three deep,
a 4-across stat banner, numbered step rows. Deleting it is a design win, not a loss.

**Also**: `public/index.html` loads Inter from Google Fonts, but **no CSS references it** —
the cascade already uses a system stack. Deleting the link removes a banned face and a
dead network request with zero visual change.

---

## Part A — Backend addendum (required; agreed)

The frontend requirements are not satisfiable against the current API.

### A1. Persist escalation — `needs_review` is currently ephemeral

`botTurn.js` emits a socket event and writes `audit_log`. Nothing sets
`negotiations.status = 'escalated'` (the enum value exists and is unused). A buyer offline
when the supplier replies never learns; a refresh loses it. "Impossible to miss" cannot be
built on that.

- Migration `0005`: add `escalated_at timestamptz`, `escalation_reason text`,
  `escalation_detail jsonb` to `negotiations`. No CHECK conflicts — `escalated` is not
  `closed`, so `outcomeReasonOnlyWhenClosed` and `noPendingWhileClosed` are unaffected.
- `botTurn.js`: all three needs_review paths set `status='escalated'` + the three columns,
  in the same transaction as the existing `audit_log` write.
- `POST /api/negotiations/:id/resume` — clears escalation, returns status to `active`.
  This is the "intervene" action. Also cleared implicitly when the buyer posts a message.
- Test: forced extraction failure leaves `status='escalated'` and the reason readable
  after a fresh query; resume clears it.

### A2. `GET /api/negotiations/:id/state` — one endpoint for the negotiation view

Nothing exposes `concession_ledger` or `policy_decisions` today. Returns:
current issues, our/their position per issue, remaining budget, ledger entries with
`magnitudeBpOfBudget` and `pairedAsk`, and the latest decision's `move` + `rationale` +
`rationaleCode`. Reuses `services/negotiation-state/buildState` plus a ledger join.
Buyer-only route — the buyer owns these targets. Cross-org 404 test required per
`.claude/rules/tenant-isolation.md`.

### A3. Supplier identity on the negotiation payload

`createNegotiation` returns `{negotiation, supplier}` but the route drops `supplier`, so
the buyer UI cannot show who it is negotiating with. Add `supplierCompanyName` /
`supplierEmail` to the list and detail responses via the existing
`supplierContacts` join.

### A4. Settings LLM section is read-only

Delete the legacy browser-storage `ApiKeySettings` entirely. `GET /api/org/llm` returns
`{ provider, model, hasKey, keySource }` — never the key, per `apps/api/CLAUDE.md`. BYOK
write path is explicitly out of scope.

---

## Part B — Vite migration

- **Create** `apps/web/package.json`: react 19, react-dom 19, react-router-dom 7,
  socket.io-client 4; dev: vite 6, `@vitejs/plugin-react`, vitest, jsdom,
  `@testing-library/react`, `@testing-library/jest-dom`. Scripts `dev` / `build` /
  `preview` / `test`. **This requires `npm install` — network access needed.**
- **`apps/web/index.html`** at package root (not `public/`): drop `%PUBLIC_URL%`, drop the
  Inter link, add `<script type="module" src="/src/main.jsx">`.
- **`vite.config.js`**: React plugin; `server.port 5173`; proxy `/api` and `/socket.io`
  (`ws: true`) → `http://localhost:5000`. The proxy makes everything same-origin, so
  cookies work with no CORS involvement and no `credentials` juggling.
- `src/index.js` → `src/main.jsx`. All JSX-bearing files → `.jsx`.
- **Delete**: `reportWebVitals.js` (web-vitals v2 API, package not installed),
  `App.test.js` (CRA stub asserting text the app never renders), `logo.svg`,
  `public/thermopads-logo.webp`, `public/manifest.json` (CRA default), `setupTests.js`
  (replaced by a vitest setup file), `InteractiveBackground.js`, and the four legacy
  page/component pairs.
- Confirm `npm run dev` boots and serves before writing any UI.

---

## Part C — Design system

### C1. Tokens to add to `theme.css`, both themes

Everything additive; no existing token changes value.

```
--font-sans      (promote the existing system stack from index.css:20)
--font-mono      (promote the existing 'SF Mono' stack from index.css:30)
--font-weight-medium / -semibold / -bold
--line-height-tight / -base
--spacing-3xs: 2px   --spacing-2xs: 4px      /* nothing below 8px exists; density needs it */
--radius-xs: 4px                              /* smallest today is 8px — too round for a pill in a table row */
--font-size-2xs: 11px  --font-size-13: 13px   /* dense table sizes */
--color-neutral / --color-neutral-light       /* no neutral status colour exists */
--color-escalate / --color-escalate-light     /* distinct from warning; warning is also used for form hints */
--z-nav / --z-dropdown / --z-overlay / --z-modal / --z-toast  /* currently hardcoded 1000/9000/9999/10000 */
```

### C2. Fixes to existing shared CSS

- Purge `.purple-btn`, `.beta-badge` indigo, `.negotiation-form` indigo focus from
  `index.css` (dead legacy, banned colours).
- `Toast.css`: replace the four `border-left: 4px solid` strips (the single most reliable
  AI tell) with a leading glyph; replace the hardcoded light-only hexes with tokens so
  toasts stop being broken in dark mode.
- Scope the global `*` transition at `theme.css:118` so dense table rows don't carry a
  0.3s `background-color` transition on hover.
- Do **not** reuse `.form-input` / `.form-label` — they have two colliding definitions
  (`index.css` vs `NegotiationWizard.css`) and whichever loads last wins. New UI uses
  new prefixed names.

### C3. Numbers are the interface

A `.num` class: `font-variant-numeric: tabular-nums`, `--font-mono`, right-aligned,
fixed decimals. Every price, quantity, bp figure and countdown uses it. Nothing in the
codebase currently sets `tabular-nums` at all.

### C4. State, unmistakable and never by colour alone

Seven display states derived from `(status, outcomeReason, pendingReplyAt, escalatedAt)`.
Each carries **a distinct glyph shape + a text label + a colour** — remove the colour and
they are still distinguishable:

| State | Glyph | Derived from |
|---|---|---|
| Draft | hollow square | `status='draft'` |
| Awaiting supplier | dotted ring | `status='awaiting_supplier'` |
| Live | filled square | `status='active'` |
| Bot replying | filled square + countdown | `pendingReplyAt` in the future |
| Stalled | hollow ring | `active`, no supplier message for > 48h |
| **Escalated** | **filled triangle** | `status='escalated'` |
| Concluded / Walked away | check / slash | `status='closed'` + `outcomeReason` |

### C5. Banned-list self-check before finishing

No purple/indigo/violet · no gradients (none in new CSS; existing ones die with their
pages) · no gradient text · no 1px border on every card · **no coloured left-border
strips** · no default `rounded-2xl shadow-lg` card · no cards in cards · system font
stack, no Inter/Geist/Poppins/Space Grotesk · monospace only for numbers and identifiers ·
no scattered all-caps labels · no three-cards-in-a-row · no centred hero with a badge ·
no 1-2-3 step row (the wizard uses a labelled segmented control, not numbered circles) ·
no horizontal stat banner · no emoji section markers · no "Everything you need to…" copy.

---

## Part D — Data layer

- **`src/lib/api.js`** — the only place `fetch` appears. Same-origin relative paths
  (the Vite proxy handles dev), `credentials: 'include'`, JSON in/out, and it throws a
  typed `ApiError { code, message, status }` parsed from the API's
  `{error:{code,message}}` envelope. **No custom headers** — the API's CORS allows
  `Content-Type` only. Grouped exports: `auth`, `org`, `invites`, `negotiations`,
  `issues`, `messages`, `supplier`.
- **`src/lib/useAuth.jsx`** — context + hook over `GET /api/auth/me` (returns
  `{userId, orgId, role, emailVerified}`) plus `GET /api/org` for name/plan.
  Three states: `loading | authed | anon`. Nothing touches `localStorage` for auth.
- **`src/lib/socket.jsx`** — one connection at app level, `io({ withCredentials: true })`.
  Exposes connection state (`connecting | live | retrying | failed`) rendered as a
  visible indicator, plus `useNegotiationSocket(id)` which emits `join_negotiation` with
  its ack and unsubscribes on unmount. Handles `connect_error` with message
  `UNAUTHENTICATED` by not retrying forever.
- **`src/components/ProtectedRoute.jsx`** — renders nothing but a skeleton until auth
  resolves; no customer data renders before then.
- `localStorage`: theme and UI prefs only.

---

## Part E — Pages

Routes are dictated by `apps/api/lib/webUrls.js` — `/verify-email?token=`,
`/login/magic?token=`, `/invites/:token`, `/s/:token`.

**Auth** — `/login`, `/signup`, `/verify-email`, `/login/magic`, `/invites/:token`,
`/forgot-password` (magic-link request; there is no password-reset endpoint, so this is
honestly labelled "email me a sign-in link"). Signup is exactly three inputs (email,
password, company name) on one screen.

**Dashboard** `/` — dense sortable table, not cards: state glyph, name, supplier, item,
target/current (`.num`, right-aligned), round `n/N`, last activity, deadline. Filter chips
by status with counts; **escalated first and always visible**. Empty state: one line
("No negotiations yet. Create one to start.") and one primary action. No illustration.

**Wizard** `/negotiations/new` — three steps, segmented control with word labels.
1. Item, quantity, supplier email. 2. Target and walk-away. 3. Everything else,
every field pre-filled, whole step skippable; weights and per-issue budgets behind
"Advanced".

The walk-away field carries the copy that matters:
> **Walk-away price** — The price at which you would rather have no deal at all.
> Not "target plus a little room": the bot will use every unit of space between your
> target and this number, and will never cross it.

with a live derived readout — "You are giving the bot 8.3% of room below target" — and
two warnings: under ~2% ("almost no room to negotiate — the bot will hold and likely
stall") and over ~25% ("a wide floor — the bot may concede a long way before stopping").

**Negotiation (buyer)** `/negotiations/:id` — the escalation block sits **above the
transcript**, full width, with the glyph, the exact reason, and the actions. Copy is
specific per reason:

- `extraction_failed` — "The bot could not read the supplier's last message. Nothing was
  sent. Reply yourself, or have it try again."
- `policy_undecided` — "The bot could not choose a move from the current position.
  Nothing was sent." + the `rationaleCode`.
- `render_failed` — "The bot decided to *{move}* but could not phrase it within the rules
  after 3 attempts. Nothing was sent." + the decided move and its rationale.

Every one states **nothing was sent to the supplier** — that is the fact the buyer needs
first. Below: transcript with pending bot reply shown to the buyer only with a live
countdown to `visibleAt`; a positions panel (target / floor / ours / theirs / remaining
budget, all `.num`); and the ledger rendered as a legible run — "round 3 · we gave 1.5%
of the price budget · asked for payment terms · they moved 0.8%". Actions: send a message
(intervene), resume, close, reissue access.

**Negotiation (supplier)** `/s/:token` then `/s/negotiation` — the code entry screen and
then the transcript and a composer. No nav, no theme toggle, no product name, no links.
Header shows the **buying company's** name only.

**Settings** `/settings` — profile, organization, members + invites (role management,
last-owner guard), plan and limits from `GET /api/org`, and the read-only LLM panel.

Loading, empty and error states ship with each page.

---

## Commits

1. Vite migration; app boots and serves.
2. Backend A1 — escalation persistence + resume endpoint + tests.
3. Backend A2/A3 — `/state` endpoint, supplier fields + tenant-isolation tests.
4. Design tokens, index.css indigo purge, Toast fix, delete InteractiveBackground.
5. Data layer — api.js, useAuth, socket provider, ProtectedRoute.
6. Auth pages.
7. Dashboard.
8. Wizard.
9. Buyer negotiation view (escalation block, countdown, positions, ledger).
10. Supplier view.
11. Settings + backend A4.
12. Manual browser verification.

---

## Verification

**Automated**: `npm test` in `apps/api` must stay green (267 tests) after the backend
addendum, with new tests for escalation persistence and `/state` cross-org 404. Vitest in
`apps/web` for `api.js` error mapping and the state-derivation helper.

**Manual, in a real browser** via the Claude browser tools, both apps running:
signup → verify (token from the API console log) → create negotiation via the wizard →
send → open `/s/<token>` in a separate context → enter the 6-digit code → post a supplier
message → observe the buyer view.

Two dev-environment facts this depends on:
- The supplier link and code never come back over HTTP by design. Both are printed by the
  console email transport; the 6-digit code is masked unless
  **`PROCUREBOT_DEV_SHOW_CODES=1`** is set for the API process.
- There is no LLM key, so the bot turn will fail at extraction and escalate. That is the
  agreed test: it exercises `needs_review`, the state the brief calls most important. I
  will report plainly that **no successful bot reply or conclusion was observed**, and
  will separately verify the pending-reply countdown and the concluded/walked-away
  presentation against seeded rows rather than claiming a live bot conversation.
