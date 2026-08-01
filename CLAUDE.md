<!-- Maintainer note: keep this file under ~120 lines. Anything that is a
     multi-step procedure, or that Claude can work out by reading the code,
     does not belong here — put it in docs/ instead. Block-level HTML comments
     like this one are stripped before loading, so they cost no context. -->

# ProcureBot

AI-driven procurement negotiation. A buyer sets targets (price, quantity, delivery, payment terms); the bot negotiates with a supplier over live chat inside guardrails and produces a summary PDF.

Built as an internal tool for one manufacturer (Thermopads). **Being rebuilt as multi-tenant B2B SaaS.** When a decision could go either way, choose the option that works for 200 customer organizations, not one.

Layout: npm workspaces — `apps/web` (React/Vite), `apps/api` (Express/Postgres), `packages/shared`. Each app has its own CLAUDE.md; read it before working in that app.

## The one rule that matters

Every tenant-scoped table has a non-null `org_id`. Every query filters on the `org_id` resolved from the **session** — never from a request body, query string, URL param, or socket payload. A user reading another company's negotiation is the failure that ends this business. If you cannot see where `org_id` is enforced in a code path you are touching, stop and say so.

## Legacy traps

`_legacy/` holds the two original repos, gitignored and read-only. Treat it as a description of *intended behaviour*, never as a pattern to copy. Specifically:

- Auth was a plaintext `dashboard_code` column compared against a user-supplied string. Remove it entirely — do not "improve" it.
- `chat_history` was a JSON-stringified array in one column. It becomes a `messages` table.
- Schema changes were ad-hoc scripts (`addStageColumn.js`) that swallowed their own errors. Use drizzle-kit migrations and let failures surface.
- Socket.io accepted any connection and any room join, unauthenticated.
- `.env` files were committed to public repos. Every pre-August-2026 credential is burned. Never write a real secret into a file in this repo.
- `routes/chat.js` was an empty 0-byte file. Delete it rather than filling it in.

## Commands

Run from the repo root:

```bash
npm install              # installs all workspaces
npm run dev              # web + api together
npm run dev:api          # api alone, port 5000
npm run dev:web          # web alone, port 5173
npm test
```

Per-app commands live in each app's CLAUDE.md. Prefer running one workspace's tests over the whole suite.

## Conventions

- ES modules everywhere. Legacy backend is CommonJS — convert as you touch it, don't leave a file half-converted.
- `camelCase` in JavaScript, `snake_case` in SQL.
- Routes stay thin. Business logic goes in `services/`.
- Errors return `{ error: { code, message } }` — `code` is stable and machine-readable, `message` is safe to show a user.
- `async`/`await`. Never callbacks (legacy sqlite3 code is callback-based).
- Validate every request body and socket payload with Zod at the boundary.
- No empty `catch` blocks. If an error is genuinely ignorable, write the one-line reason.
- Never log negotiation content, buyer or supplier emails, or API keys. This app holds other companies' confidential commercial terms.

## Plans and limits

Plan limits live in exactly one place: `packages/shared/plans.js`. Never hardcode a quota, seat count, or feature flag anywhere else.

## Working with me

I am building my first product at this scale and I learn from the explanation, not the diff.

- Plan before any change spanning more than two files. Show me the plan first.
- For work spanning both apps, write the plan to `docs/plans/<name>.md` before editing — long sessions compact, and the file survives.
- One concern per commit.
- Run the code and confirm it starts before telling me something is done.
- If the legacy approach is wrong, say it's wrong and why. Don't port it faithfully out of politeness.
- Ask before adding a dependency.
- When you say a task is complete, state what you actually verified versus what you assumed.

## Deeper context

Read these on demand — they are deliberately not auto-loaded:

- `docs/ARCHITECTURE.md` — data model, target stack, negotiation domain logic
- `docs/AUDIT.md` — legacy codebase audit (generated in migration step 1)
- `docs/DESIGN_SYSTEM.md` — existing visual language and dark mode tokens
- - `docs/NEGOTIATION-ENGINE.md` — negotiation policy design, model-independent by construction
- `docs/DECISION-supplier-access.md` — supplier access and org model decision
- `docs/DESIGN-PRINCIPLES.md` — design rules (banned patterns, tokens), onboarding flow, and anti-slop constraints