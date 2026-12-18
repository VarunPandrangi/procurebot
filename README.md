# ProcureBot

[Workflow overview](#workflow-overview) · [Quick check](#quick-check)

A procurement negotiation workspace for buyers and suppliers. Draft terms, invite a supplier, track offers, and export a printable conversation record. A rules-based policy determines which moves are allowed. An optional language model interprets offers and writes the reply. When the model cannot safely continue, a buyer can take over.

| Workspace | Role |
| --- | --- |
| [`apps/web`](apps/web) | React and Vite buyer and supplier workspaces |
| [`apps/api`](apps/api) | Express API, Socket.IO, Drizzle and PostgreSQL |
| [`packages/shared`](packages/shared) | Shared validation and plan definitions |

![ProcureBot showing buyer negotiation pipeline](docs/screenshots/readme-preview.jpg)

[ProcureBot buyer workspace sign-in](docs/screenshots/buyer-sign-in.jpg)

The sign-in and setup screens feature a real-time 3D flange, bearing, and bolt. The assembly changes pose as the buyer advances through setup and holds still when reduced motion is enabled.

[Buyer pipeline](docs/screenshots/buyer-pipeline.jpg) · [Negotiation setup](docs/screenshots/negotiation-setup.jpg) · [Conversation](docs/screenshots/negotiation-workspace.jpg) · [Dark workspace](docs/screenshots/conversation-dark.jpg) · [Supplier workspace](docs/screenshots/supplier-workspace.jpg)

The buyer pipeline groups negotiations by status and lists upcoming deadlines. Filter the records with the keyboard or search by item, negotiation name, or supplier.

## Run locally

Use Node.js 22 or later, npm and a local PostgreSQL instance. Run these commands from the repository root.

```sh
npm ci
createdb procurebot
cp apps/api/.env.example apps/api/.env
```

Use `Copy-Item apps/api/.env.example apps/api/.env` in PowerShell. Set `DATABASE_URL` to the database owner or migration connection. Set `APP_DATABASE_URL` to the separate `procurebot_app` runtime connection. The runtime role is created by the migrations and uses PostgreSQL row-level security. The migration account needs permission to create the role.

```sh
npm run db:migrate --workspace=apps/api
psql -d procurebot
```

In `psql`, run `\password procurebot_app` as the role administrator and enter the local password you set in `APP_DATABASE_URL`. When the database is remote or uses a different user, pass the same migration connection details to `psql`. Exit with `\q`, then start the API and web workspace.

```sh
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). The dev server forwards `/api` and `/socket.io` to port 5000, and `GET /api/health` is the API liveness check.

## Try a negotiation

1. Create a buyer account and organization, then draft a negotiation with synthetic terms.
2. For a local demo, set `PROCUREBOT_DEV_SHOW_CODES=1` in `apps/api/.env` and restart the API. Use the verification link from the API terminal, then send a supplier invitation. Configure Resend for actual email delivery.
3. Open the supplier link in a separate browser session, enter the supplier code, and view messages from both sides. With the local demo setting enabled, the supplier link and code appear in the API terminal.
4. Configure an LLM provider if you want automated extraction and responses, or send a reply as the buyer.
5. In the buyer workspace, use **Export transcript** to view delivered messages in chronological order. Choose **Print or save PDF** to save the transcript through your browser.

| Configuration | When to set it |
| --- | --- |
| `DATABASE_URL`, `APP_DATABASE_URL` | Migrations and database-backed API work |
| `RESEND_API_KEY`, `EMAIL_FROM_ADDRESS`, `EMAIL_SUPPLIER_FROM_DOMAIN` | Actual email delivery |
| `RESEND_WEBHOOK_SECRET` | Resend event delivery |
| `LLM_PROVIDER`, `LLM_API_KEY`, `LLM_MODEL` | Model-backed negotiation turns |
| `PORT`, `WEB_ORIGIN` | Override the API port or web origin in `apps/api/.env` |
| `VITE_API_TARGET` | Set in `apps/web/.env` if the API is running on a different origin |

![Set buyer details and negotiation terms.](docs/screenshots/negotiation-setup.jpg)

![Open the supplier conversation from the invitation.](docs/screenshots/supplier-workspace.jpg)

## Checks

```sh
npm run build
npm test --workspace=apps/web
npm test --workspace=apps/api -- policy-engine validation email-transport
npm test
```

Use a dedicated migrated database for the full test suite. It creates test organizations and negotiations. The replay suite can also use an optional local legacy SQLite fixture.

The web build outputs to `apps/web/dist/`. For hosted use, serve the built SPA with route fallback and route `/api` and `/socket.io` to the API under the same origin.

## Bring over a legacy workspace

This repository contains the web app, API, shared definitions, and the SQLite-to-PostgreSQL importer. A fresh install only needs this repository and PostgreSQL.

To bring over old negotiations, make a local copy of the legacy SQLite database, migrate the destination PostgreSQL database, and run the importer with the runtime connection configured:

```sh
npm run import:legacy --workspace=apps/api -- "/absolute/path/to/negotiations.db" "Imported negotiations"
```

The importer creates an organization and carries over negotiations and their transcripts. It skips legacy access codes and provider keys. Review buyer memberships and imported price limits before sending new supplier invitations.

See the [architecture](docs/ARCHITECTURE.md), [negotiation engine](docs/NEGOTIATION-ENGINE.md), and [supplier access design](docs/DECISION-supplier-access.md) for design history and implementation notes.

## From policy to supplier response

```mermaid
flowchart LR
  A["Buyer defines terms"] --> B["Supplier invite and access code"]
  B --> C["Tenant-scoped negotiation workspace"]
  C --> D["Optional term extraction"]
  D --> E["Policy checks proposed terms"]
  E --> F["Respond or escalate to buyer"]
  C --> G[("PostgreSQL audit and state")]
```

The policy engine controls the allowed negotiation moves. The optional model helps interpret messages and draft replies. Keeping those responsibilities separate lets the buyer test the negotiation logic without paying for model calls.

![Review the transcript and current positions as the buyer.](docs/screenshots/negotiation-workspace.jpg)

## Workflow overview

![Negotiation lifecycle](docs/workflow.svg)

1. Set buyer terms.
2. Invite a supplier.
3. Exchange offers.
4. Export transcript.

![Preview of the animated 3D assembly in the setup screen.](docs/screenshots/procurebot.gif)

## Quick check

1. Open a buyer workspace.
2. Create a negotiation with one supplier.
3. Open the supplier link in a separate browser profile.
4. Send a message from each side.
5. Export the transcript as the buyer.

**Expected result.** The supplier link opens the assigned negotiation. Each side receives the other side’s message. The buyer can download the PDF.

**If the check fails.** If the API cannot start, check that PostgreSQL is ready. If the supplier link has expired, reissue it from the buyer workspace.
