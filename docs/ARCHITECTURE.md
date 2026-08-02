# Architecture

Reference document. Not loaded into every session — read it when the task needs it.

## The product

A buyer (procurement manager at a manufacturing company) needs to negotiate a purchase with a supplier. Doing this by hand costs days of email and lands wherever the buyer's patience runs out. ProcureBot runs the negotiation instead: the buyer sets targets and a walk-away point, the bot argues for those terms in real time, and the buyer gets a transcript and a summary PDF.

The original user is a manufacturer buying industrial inputs. The customers being sold to are companies with the same problem: recurring purchases, multiple suppliers, and no leverage from a procurement team too small to negotiate every line.

### Why the domain is unusual

- **The stakes are asymmetric.** A bot that negotiates 3% worse than a human costs a customer real money every order. A bot that leaks their supplier pricing to a competitor ends the relationship permanently.
- **The counterparty is adversarial and can type.** Suppliers will eventually work out they're talking to an LLM. Prompt injection isn't a theoretical risk here — it's the counterparty's rational strategy.
- **The data is commercially sensitive.** Supplier pricing and negotiation positions are among the most confidential things a manufacturer holds. This raises the bar on tenancy, logging, and retention well above a typical CRUD SaaS.

## Data model

Tenancy chain: `organizations` → `memberships` → `users`. A user can belong to several organizations; the session carries an active one.

| Table | Notes |
|---|---|
| `organizations` | The tenant. Name, slug, plan, created_at. |
| `users` | Identity only. No org data on this table. |
| `memberships` | user ↔ org, with `role` (owner / admin / member). |
| `negotiations` | `org_id`, `created_by_user_id`, name, supplier contact, status, stage, mode. |
| `negotiation_targets` | Target and walk-away terms. Split from `negotiations` so the walk-away point is auditable and hard to overwrite accidentally. |
| `messages` | One row per turn. `negotiation_id`, `role` (buyer / supplier / bot / system), content, created_at. Replaces the legacy `chat_history` JSON blob. |
| `org_llm_keys` | Customer-supplied provider keys, encrypted at rest. |
| `subscriptions` | Plan, status, provider ids, current period end. |
| `usage_events` | Append-only. One row per billable action. Source of truth for metering. |
| `audit_log` | Who did what, when. Enterprise buyers ask for this in security review. |

Invariants: every tenant-scoped table has non-null `org_id`; money is integer minor units plus a currency column; timestamps are `timestamptz` in UTC.

## Negotiation flow

1. Buyer completes the wizard: item, quantity, target price, acceptable ranges, walk-away point, delivery and payment terms, negotiation mode (aggressive / balanced / relationship-preserving).
2. A negotiation is created and a supplier is invited.
3. Turns flow over socket.io. Each supplier message goes to the LLM with the negotiation state and the buyer's guardrails.
4. **Guardrail evaluation happens in code after the model returns**, before the reply is sent. The walk-away point is enforced by a comparison, not by a prompt instruction — an instruction is a suggestion the counterparty can argue with.
5. On conclusion, a summary PDF is generated with final terms and the full transcript.

Stages exist so the bot can open differently from how it closes. Preserve that behaviour through the rewrite; it's the part that came from the original user's actual experience of negotiating.

## Target stack

| Layer | Choice | Why |
|---|---|---|
| Frontend | React 19, Vite | Existing components and CSS carry over; CRA is unmaintained |
| Backend | Express 5, ES modules | Already Express 5; minimal churn |
| Database | Postgres via Drizzle | Multi-tenancy needs real constraints and indexes |
| Real-time | socket.io | Already in use both sides |
| LLM | DeepSeek default, provider-abstracted | Cost, plus customers may bring their own key |
| Auth | Session cookies, httpOnly | Tokens in localStorage are one XSS from account takeover |
| Validation | Zod, shared schemas | Same rules enforced on both sides |

## Deployment

Vercel (web) · Render (api) · Neon (Postgres) · Upstash (Redis) · Resend (email) · Razorpay (billing) · Sentry · PostHog. All free tier initially.

Two constraints this imposes: the API host has **no persistent disk**, so nothing may be written to the filesystem expecting it to survive; and the free instance sleeps after inactivity, so cold starts are visible and background work cannot rely on the process staying alive.

## Known open questions

- Playwright ships Chromium (~300 MB) for PDF generation against a 512 MB instance. Likely needs replacing with a lighter renderer.
- Supplier identity: today suppliers arrive via a link with no account. Real customers will eventually want verified supplier identity and audit trails.
- Email deliverability: negotiation invites landing in spam breaks the core loop.
- Data retention and residency: Indian enterprise buyers will ask. Decide before signing one, not after.
