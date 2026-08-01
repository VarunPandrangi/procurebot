#!/usr/bin/env node
// apps/api/scripts/import-legacy-sqlite.js
//
//   node scripts/import-legacy-sqlite.js <path-to-negotiations.db> "<Org Name>"
//
// Imports a legacy SQLite negotiations.db (the single-table,
// single-tenant schema in _legacy/procurebot-backend/models/Negotiation.js)
// into the new multi-tenant Postgres schema, under one brand-new
// organization. Uses db/client.js — the same withNewOrganization /
// withOrgContext this app's routes will use — so the import is subject to
// the same RLS-backed tenant isolation as anything else touching the
// database; there is no separate "admin bulk-load" code path here.
//
// Uses Node's built-in `node:sqlite` (DatabaseSync) to read the legacy
// file, not a new dependency. This is a real, documented trade-off:
// node:sqlite requires Node 22+, one major version above the Node 20+
// floor stated in apps/api/CLAUDE.md. It was chosen over adding
// better-sqlite3 (a native-compiled dependency) specifically because
// CLAUDE.md says to ask before adding a dependency, and this script's
// entire purpose is a handful of one-time historical imports — not a
// runtime dependency of the product. If Node 20/21 compatibility for this
// specific script turns out to matter, swap this one block for
// better-sqlite3; nothing else in this file would need to change.
//
// What this script deliberately does NOT import, and why:
//
// - target_details.llm_config (the buyer's plaintext LLM API key,
//   embedded in the legacy row and — per docs/AUDIT.md §3.1/§6 finding
//   S1 — handed to the supplier's browser on every page load). Counted
//   and reported, never written anywhere in the new schema.
// - dashboard_code. CLAUDE.md's legacy-traps section is explicit: this
//   was a plaintext shared secret compared with `=`, and it is removed
//   entirely, not ported or improved. Imported buyers get no password;
//   they set one (or use a magic link) through whatever the real signup
//   flow turns out to be — this script only seeds `users` and
//   `memberships` rows with a null password hash.
// - A fabricated walk-away point. The legacy schema has no such field —
//   docs/AUDIT.md finding N3 is that the walk-away point never existed
//   anywhere in the old system, which is the audit's single largest
//   negotiation-quality finding. Inventing one during import would
//   silently manufacture data that looks authoritative but isn't. Where
//   a negotiation_issues row is created at all (see parseLegacyPrice
//   below), walkAwayValue is set equal to targetValue and flagged in
//   `notes` — a value that satisfies the schema's NOT NULL and
//   favorable-side CHECK constraints without pretending to know
//   something nobody recorded. This is a decision to record in
//   docs/OPEN-QUESTIONS.md before any imported negotiation is used for
//   real policy replay.
//
// Multi-item legacy negotiations: docs/AUDIT.md's appendix and
// db/schema.js's modeling note both treat "one wizard submission, many
// suppliers" as the pattern worth keeping, and the new schema is one
// negotiation per item (see db/schema.js's comment on the negotiations
// table). A legacy row with N items becomes N new negotiations sharing
// one negotiation_batches row — the batch preserves "these came from one
// original submission" without forcing multi-item back into a single
// negotiation row.

import 'dotenv/config';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { withNewOrganization } from '../db/client.js';
import {
  users,
  memberships,
  supplierContacts,
  negotiationBatches,
  negotiations,
  negotiationIssues,
  messages,
} from '../db/schema.js';

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const [, , dbPathArg, orgNameArg] = process.argv;

if (!dbPathArg || !orgNameArg) {
  console.error('Usage: node scripts/import-legacy-sqlite.js <path-to-negotiations.db> "<Org Name>"');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CURRENCY_MAP = {
  'INR (₹)': 'INR',
  'USD ($)': 'USD',
  'EUR (€)': 'EUR',
};

function normalizeCurrency(raw, warn) {
  if (raw && CURRENCY_MAP[raw]) return CURRENCY_MAP[raw];
  if (typeof raw === 'string' && /^[A-Z]{3}$/.test(raw)) return raw;
  warn(`unrecognized currency ${JSON.stringify(raw)}, defaulting to INR`);
  return 'INR';
}

// Legacy prices are free text: "34,000", "₹500", "8.50", or outright
// garbage ("adsf", "r"). Best-effort only — strip thousands separators
// and currency symbols, then require the result to be a finite, positive
// number. Anything else returns null and the caller skips creating an
// issue row rather than inventing one from unparseable input.
function parseLegacyMoney(raw) {
  if (raw === null || raw === undefined) return null;
  const stripped = String(raw).replace(/[,₹$€\s]/g, '');
  if (!/^\d+(\.\d+)?$/.test(stripped)) return null;
  const n = Number(stripped);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

// Fixed 4-decimal-place scale, matching db/schema.js's rationale for
// negotiation_issues.valueScale: Indian per-unit pricing routinely
// exceeds 2 decimals, and a fixed scale keeps this script simple. Values
// with more than 4 real decimal places would lose precision here; none
// were observed in the legacy data this script was built against
// (negotiations-backup.db).
const PRICE_SCALE = 4;
function toScaledInt(n) {
  return Math.round(n * 10 ** PRICE_SCALE);
}

function mapMessageRole(sender) {
  switch (sender) {
    case 'buyer': return 'buyer';
    case 'supplier': return 'supplier';
    case 'AI_bot': return 'bot';
    case 'system': return 'system';
    default: return 'system';
  }
}

function mapStatus(legacyStatus) {
  return legacyStatus === 'concluded'
    ? { status: 'closed', outcomeReason: 'concluded' }
    : { status: 'active', outcomeReason: null };
}

function parseDate(raw, fallback) {
  const d = raw ? new Date(raw) : null;
  return d && !Number.isNaN(d.getTime()) ? d : fallback;
}

function slugify(name) {
  return `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}-${randomUUID().slice(0, 8)}`;
}

// ---------------------------------------------------------------------------
// Read the legacy database
// ---------------------------------------------------------------------------

const legacyDb = new DatabaseSync(dbPathArg, { readOnly: true });
const legacyRows = legacyDb.prepare('SELECT * FROM negotiations ORDER BY id').all();
legacyDb.close();

console.log(`Read ${legacyRows.length} legacy negotiation row(s) from ${dbPathArg}`);

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

const summary = {
  negotiationsCreated: 0,
  messagesCreated: 0,
  issuesCreated: 0,
  llmConfigRowsSkipped: 0,
  unparseablePrices: 0,
  warnings: [],
};

function warn(context, msg) {
  const line = `[legacy row ${context}] ${msg}`;
  summary.warnings.push(line);
  console.warn('WARN', line);
}

const result = await withNewOrganization(
  { name: orgNameArg, slug: slugify(orgNameArg) },
  async (tx, org) => {
    console.log(`Created organization ${org.name} (${org.id})`);

    const userIdByEmail = new Map();
    const supplierIdByEmail = new Map();

    async function ensureUser(email) {
      const key = (email || '').trim().toLowerCase() || `unknown-buyer-${randomUUID()}@imported.invalid`;
      if (userIdByEmail.has(key)) return userIdByEmail.get(key);
      const existing = await tx.select({ id: users.id }).from(users).where(eq(users.email, key));
      let userId;
      if (existing.length > 0) {
        userId = existing[0].id;
      } else {
        const [created] = await tx.insert(users).values({ email: key }).returning({ id: users.id });
        userId = created.id;
      }
      await tx.insert(memberships).values({ orgId: org.id, userId, role: 'owner' })
        .onConflictDoNothing();
      userIdByEmail.set(key, userId);
      return userId;
    }

    async function ensureSupplier(email, companyName, contactName) {
      const key = (email || '').trim().toLowerCase() || `unknown-supplier-${randomUUID()}@imported.invalid`;
      if (supplierIdByEmail.has(key)) return supplierIdByEmail.get(key);
      const [supplier] = await tx.insert(supplierContacts).values({
        orgId: org.id,
        companyName: companyName || 'Unknown Supplier',
        contactName: contactName || null,
        email: key,
      }).returning({ id: supplierContacts.id });
      supplierIdByEmail.set(key, supplier.id);
      return supplier.id;
    }

    for (const row of legacyRows) {
      const ctx = row.id;
      let targetDetails;
      try {
        targetDetails = row.target_details ? JSON.parse(row.target_details) : {};
      } catch {
        warn(ctx, 'target_details did not parse as JSON; treating as empty');
        targetDetails = {};
      }

      if (targetDetails.llm_config) {
        summary.llmConfigRowsSkipped += 1;
      }

      let chatHistory;
      try {
        chatHistory = row.chat_history ? JSON.parse(row.chat_history) : [];
      } catch {
        warn(ctx, 'chat_history did not parse as JSON; treating as empty');
        chatHistory = [];
      }

      const currency = normalizeCurrency(targetDetails.currency, (m) => warn(ctx, m));
      const buyerUserId = await ensureUser(row.buyer_email);
      const supplierContactId = await ensureSupplier(
        row.supplier_email,
        targetDetails.supplierName,
        targetDetails.representative,
      );

      const items = Array.isArray(targetDetails.items) && targetDetails.items.length > 0
        ? targetDetails.items
        : [{ name: '(unspecified item)' }];

      const [batch] = await tx.insert(negotiationBatches).values({
        orgId: org.id,
        createdByUserId: buyerUserId,
        name: row.name || `Imported negotiation ${ctx}`,
      }).returning({ id: negotiationBatches.id });

      const createdAt = parseDate(row.created_at, new Date());
      const updatedAt = parseDate(row.updated_at, createdAt);
      const { status, outcomeReason } = mapStatus(row.status);
      let primaryNegotiationId = null;

      for (const item of items) {
        const [negotiation] = await tx.insert(negotiations).values({
          orgId: org.id,
          batchId: batch.id,
          createdByUserId: buyerUserId,
          supplierContactId,
          name: row.name || `Imported negotiation ${ctx}`,
          itemName: item.name || '(unspecified item)',
          itemDescription: item.description || null,
          supplierRepresentativeName: targetDetails.representative || null,
          currency,
          status,
          outcomeReason,
          // No deadline or round-count concept existed in the legacy
          // schema at all. Synthesized so the NOT NULL/CHECK constraints
          // are satisfiable; not a real deadline anyone set.
          deadlineAt: new Date(createdAt.getTime() + 30 * 24 * 60 * 60 * 1000),
          plannedRounds: 10,
          isDemo: false,
          openedAt: createdAt,
          concludedAt: status === 'closed' ? updatedAt : null,
          createdAt,
          updatedAt,
        }).returning();
        summary.negotiationsCreated += 1;
        if (primaryNegotiationId === null) primaryNegotiationId = negotiation.id;

        const targetPrice = parseLegacyMoney(item.targetPrice);
        const quotedPrice = parseLegacyMoney(item.quotedPrice);
        if (targetPrice !== null) {
          await tx.insert(negotiationIssues).values({
            orgId: org.id,
            negotiationId: negotiation.id,
            issueKey: 'unit_price',
            valueKind: 'money',
            direction: 'lower_is_better',
            currency,
            valueScale: PRICE_SCALE,
            quotedValue: quotedPrice !== null ? toScaledInt(quotedPrice) : null,
            targetValue: toScaledInt(targetPrice),
            // No walk-away point exists in the legacy data (audit finding
            // N3). Set equal to target so the favorable-side CHECK
            // constraint is satisfiable; this is NOT a real floor and
            // must not be used for policy enforcement as-is. See the
            // file header and docs/OPEN-QUESTIONS.md.
            walkAwayValue: toScaledInt(targetPrice),
            weightBp: 10000,
            concessionBudget: 0,
            notes: 'Imported from legacy data. walk_away_value is a placeholder equal to target_value — '
              + 'the legacy schema had no walk-away/reservation-price field at all. Do not treat this as a '
              + 'real floor; correct it before using this negotiation for policy replay or enforcement.',
          });
          summary.issuesCreated += 1;
        } else {
          summary.unparseablePrices += 1;
          warn(ctx, `item ${JSON.stringify(item.name)}: unparseable price (target=${JSON.stringify(item.targetPrice)}, quoted=${JSON.stringify(item.quotedPrice)}) — no negotiation_issues row created`);
        }
      }

      // Full transcript, preserved verbatim under the first (or only)
      // item's negotiation — legacy chat_history was one conversation per
      // row regardless of how many items[] existed, so it cannot be
      // meaningfully split across the N new negotiations created above.
      // Historical messages are not "pending": isPending is always false
      // and visibleAt equals the original timestamp.
      for (const msg of chatHistory) {
        const ts = parseDate(msg.timestamp, createdAt);
        await tx.insert(messages).values({
          orgId: org.id,
          negotiationId: primaryNegotiationId,
          role: mapMessageRole(msg.sender),
          content: typeof msg.text === 'string' ? msg.text : JSON.stringify(msg.text ?? ''),
          isPending: false,
          visibleAt: ts,
          createdAt: ts,
        });
        summary.messagesCreated += 1;
      }
    }

    return org;
  },
);

console.log('\nImport complete.');
console.log(`  Organization:            ${result.name} (${result.id})`);
console.log(`  Negotiations created:     ${summary.negotiationsCreated}`);
console.log(`  Messages created:         ${summary.messagesCreated}`);
console.log(`  Price issues created:     ${summary.issuesCreated}`);
console.log(`  Unparseable prices:       ${summary.unparseablePrices} (no issue row created)`);
console.log(`  llm_config rows skipped:  ${summary.llmConfigRowsSkipped} (API key never imported)`);
if (summary.warnings.length > 0) {
  console.log(`  Warnings:                 ${summary.warnings.length} (see above)`);
}
if (summary.issuesCreated > 0) {
  console.log(
    '\nNOTE: every negotiation_issues row created above has walk_away_value == target_value — '
    + 'a placeholder, not a real floor. See this script\'s file header.',
  );
}

process.exit(0);
