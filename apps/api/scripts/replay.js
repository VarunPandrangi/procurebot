// apps/api/scripts/replay.js
//
//   node scripts/replay.js --walkaway-rule=quoted [--db=<path>] [--profile=balanced] [--json]
//   node scripts/replay.js --walkaway-rule=target-plus-bp:500
//
// Deliberately NO `#!/usr/bin/env node` line. test/replay.test.js imports
// this file to test its pure functions, and Vite's SSR loader does not
// strip shebangs from an imported module — Node then throws
// "SyntaxError: Invalid or unexpected token" on the `#`, with no stack
// and the failure attributed to the importing test file, which is a
// genuinely nasty half hour. The script is always run as
// `node scripts/replay.js` or `npm run replay`, so the shebang bought
// nothing (and does nothing on Windows regardless).
//
// The measurement loop. docs/NEGOTIATION-ENGINE.md's "What to measure":
// replay the 20 historical negotiations and track final price against
// target, concessions made per concession received, rounds to conclusion,
// and how often the walk-away point was respected.
//
// ---------------------------------------------------------------------
// THREE THINGS THAT ARE DELIBERATE AND WOULD OTHERWISE LOOK LIKE BUGS
// ---------------------------------------------------------------------
//
// 1. IT READS THE SQLITE BACKUP DIRECTLY, not the Postgres import. The
//    dev database holds ~1300 orgs of accumulated test fixtures; running
//    the measurement through the importer would couple these numbers to
//    import-script correctness for no gain. Reading the file directly
//    also means anyone holding negotiations-backup.db can reproduce the
//    numbers with no database at all.
//
// 2. --walkaway-rule IS REQUIRED AND HAS NO DEFAULT. The legacy system
//    had no walk-away field — that is docs/AUDIT.md finding N3, and
//    scripts/import-legacy-sqlite.js documents that it sets
//    walkAwayValue = targetValue rather than invent one, flagging the
//    question as something to resolve "before any imported negotiation is
//    used for real policy replay". This is that moment. A silently chosen
//    rule would mean every "walk-away respected" figure measured the
//    assumption rather than the engine, so the harness refuses to run
//    without one and prints the rule and every derived floor in the
//    report.
//
// 3. IT MAKES NO LLM CALL. Stages 1 and 4 are the only ones that need a
//    model, and the four metrics above are pure policy output. Historical
//    supplier text is read by a deterministic numeric parser instead of
//    by the extraction stage. This is not a workaround for the missing
//    API key — it is the architecture's central claim made measurable:
//    if these numbers can be produced without a model, then the
//    negotiation strategy genuinely does not depend on which model is
//    configured.

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPolicyProfile, assertProfile } from '@procurebot/shared';
import { decide } from '../services/policy/index.js';
import { packageUtilityBp } from '../services/policy/utility.js';
import { parsePriceToScaled } from '../services/extraction/index.js';
import { validateRendition } from '../services/validation/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB = path.resolve(HERE, '../../../negotiations-backup.db');

const PRICE_SCALE = 2;
const PLANNED_ROUNDS = 10;

// ---------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------

function parseArgs(argv) {
  const args = {};
  for (const raw of argv.slice(2)) {
    const [key, ...rest] = raw.replace(/^--/, '').split('=');
    args[key] = rest.length ? rest.join('=') : true;
  }
  return args;
}

function usage(message) {
  process.stderr.write(`${message}\n\n`);
  process.stderr.write(`Usage:
  node scripts/replay.js --walkaway-rule=<rule> [--db=<path>] [--profile=<key>] [--json]

Walk-away rules (required — see the header of this file for why there is no default):
  quoted               floor = the supplier's own opening quote from the legacy record
  target-plus-bp:N     floor = the target worsened by N basis points

Examples:
  node scripts/replay.js --walkaway-rule=quoted
  node scripts/replay.js --walkaway-rule=target-plus-bp:500
`);
  process.exit(2);
}

/**
 * Build the walk-away derivation named on the command line.
 * Returns { label, describe, derive(target, quoted) -> value|null }.
 */
function buildWalkAwayRule(spec) {
  if (spec === 'quoted') {
    return {
      label: 'quoted',
      describe: "floor = the supplier's opening quote recorded in the legacy row",
      derive: (target, quoted) => (quoted === null ? null : quoted),
    };
  }
  const m = /^target-plus-bp:(\d+)$/.exec(spec || '');
  if (m) {
    const bp = Number(m[1]);
    return {
      label: `target-plus-bp:${bp}`,
      describe: `floor = target worsened by ${bp} bp (${(bp / 100).toFixed(2)}%)`,
      derive: (target) => Math.round(target * (1 + bp / 10000)),
    };
  }
  return null;
}

// ---------------------------------------------------------------------
// Legacy record parsing
// ---------------------------------------------------------------------

function safeJson(text, fallback) {
  try {
    return JSON.parse(text || '');
  } catch {
    return fallback;
  }
}

/**
 * The legacy `target_details` column holds three different shapes across
 * the 20 rows, because the wizard was rewritten twice and nothing
 * migrated the old rows:
 *   - flat:      { price, payment_terms, ... }
 *   - items:     { items: [{ targetPrice, quotedPrice, ... }], ... }
 *   - suppliers: { suppliers: [{ items: [...] }], ... }
 * Returns { target, quoted, itemName } in scaled integers, or null.
 */
function readTargets(targetDetails) {
  const td = safeJson(targetDetails, {});

  if (Array.isArray(td.items) && td.items.length) {
    const item = td.items[0];
    return {
      itemName: item.name ?? null,
      target: parsePriceToScaled(item.targetPrice, PRICE_SCALE),
      quoted: parsePriceToScaled(item.quotedPrice, PRICE_SCALE),
    };
  }

  if (Array.isArray(td.suppliers) && td.suppliers.length) {
    const item = td.suppliers[0]?.items?.[0];
    if (!item) return { itemName: null, target: null, quoted: null };
    return {
      itemName: item.name ?? null,
      target: parsePriceToScaled(item.targetPrice, PRICE_SCALE),
      quoted: parsePriceToScaled(item.quotedPrice, PRICE_SCALE),
    };
  }

  return {
    itemName: null,
    target: parsePriceToScaled(td.price, PRICE_SCALE),
    quoted: null,
  };
}

/**
 * How far from the opening quote a number may sit and still be read as a
 * price. A supplier's counter in a live negotiation does not land outside
 * half to double their own opening number; a quantity ("1000 pieces") or
 * a term ("30 days") almost always does.
 *
 * Started at a factor of 4 and tightened to 2 after the first run: at 4,
 * negotiation 21 (target 90.00, quote 100.00) read a stray "25" as an
 * offer and reported a 72% below-target "win" that never happened. The
 * headline metric was being set by a parsing artifact.
 */
const PRICE_WINDOW_FACTOR = 2;

/**
 * The deterministic stand-in for stage 1 on historical text.
 *
 * Takes the FIRST in-window number, not the last. Supplier counters are
 * overwhelmingly written as "Price per Unit: $95 (instead of your $100)"
 * — the offer leads and the reference trails, so last-number reads back
 * the buyer's own quote as though the supplier had proposed it.
 *
 * This is a replay-only approximation of what stage 1 does with a model,
 * and the report states its fidelity rather than burying it. Where it
 * cannot find a price it returns null and the round runs on the previous
 * position, which is also what the real pipeline does when a supplier
 * message contains no offer.
 */
export function parseSupplierOffer(text, { target, quoted }) {
  if (!text) return null;

  const reference = quoted ?? target;
  if (!(reference > 0)) return null;

  const re = /\d[\d,]*(?:\.\d+)?/g;
  let m = re.exec(text);
  while (m !== null) {
    const value = Number(m[0].replace(/,/g, ''));
    if (Number.isFinite(value)) {
      const scaled = Math.round(value * 10 ** PRICE_SCALE);
      if (scaled >= reference / PRICE_WINDOW_FACTOR && scaled <= reference * PRICE_WINDOW_FACTOR) {
        return scaled;
      }
    }
    m = re.exec(text);
  }
  return null;
}

/**
 * Does this supplier turn quote the buyer's own target back at them?
 *
 * Not a parser detail — a finding. The legacy system published the
 * buyer's target price in its opening message (docs/AUDIT.md N1), so
 * several historical transcripts contain suppliers repeating that number
 * back ("We understand your target price of 150 INR/unit"). Any replay
 * that reads supplier text inherits the leak, and a run that "hits target
 * exactly" on such a record is measuring the old bug, not the new engine.
 * Counted and reported separately so those results are not read as wins.
 */
export function echoesTarget(text, target) {
  if (!text || target === null) return false;
  const scaled = target / 10 ** PRICE_SCALE;
  const forms = [String(target), scaled.toFixed(PRICE_SCALE), String(scaled), String(Math.round(scaled))];
  const mentionsTarget = /\btarget\b/i.test(text);
  return mentionsTarget && forms.some((f) => text.includes(f));
}

// ---------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------

function buildIssue({ target, quoted, floor }) {
  return {
    id: 'issue-price',
    issueKey: 'unit_price',
    valueKind: 'money',
    direction: 'lower_is_better',
    unitCode: null,
    currency: 'INR',
    valueScale: PRICE_SCALE,
    quotedValue: quoted,
    targetValue: target,
    walkAwayValue: floor,
    weightBp: 10000,
    concessionBudget: Math.max(1, Math.abs(floor - target)),
    concessionUsed: 0,
    version: 1,
  };
}

function makeSnapshot({
  issue, ourValue, theirValue, roundNumber, elapsedFraction,
  ledger, profileKey,
}) {
  // ledger.lastReceivedRound is load-bearing now that stalemate detection
  // exists: it is what "rounds since they last moved" is measured from.
  // It was hardcoded null here at first, which would have made stalemate
  // fire off roundNumber alone on every record and turned the reported
  // walk-away counts into noise.
  return {
    stateVersion: 'state-v1',
    negotiation: {
      id: 'replay',
      status: 'in_progress',
      currency: 'INR',
      policyProfile: profileKey,
      roundNumber,
      plannedRounds: PLANNED_ROUNDS,
      deadlineAt: null,
      openedAt: null,
      utilityAtAllFloorsBp: null,
    },
    time: {
      now: null,
      elapsedMs: 0,
      remainingMs: elapsedFraction >= 1 ? -1 : 1,
      elapsedFraction,
    },
    issues: [issue],
    positions: {
      unit_price: {
        issueId: issue.id,
        ourValue,
        theirValue,
        remainingBudget: issue.concessionBudget - issue.concessionUsed,
      },
    },
    ledger,
    ledgerEntries: [],
    counterparty: {
      stance: 'unknown',
      askedQuestion: false,
      claims: [],
      lastMessageLength: 70,
      supplierMessageCount: roundNumber,
    },
    counts: { messages: roundNumber * 2, botMessages: roundNumber, extractions: roundNumber },
  };
}

function replayOne(record, { rule, profile }) {
  const { target, quoted, itemName } = readTargets(record.target_details);
  const chat = safeJson(record.chat_history, []);
  const supplierTurns = chat.filter((m) => m.sender === 'supplier');

  if (target === null) {
    return { id: record.id, replayable: false, reason: 'no parseable target price' };
  }
  if (supplierTurns.length === 0) {
    return { id: record.id, replayable: false, reason: 'no supplier turns to replay' };
  }

  const floor = rule.derive(target, quoted);
  if (floor === null) {
    return { id: record.id, replayable: false, reason: `walk-away rule "${rule.label}" has no input (no quoted price on this record)` };
  }
  // db/schema.js's targetOnFavorableSideOfFloor CHECK: for
  // lower_is_better the target must sit at or below the floor. A legacy
  // row whose target exceeds its own quote cannot produce a valid issue
  // under the `quoted` rule, and inventing a clamp would be inventing
  // data.
  if (target > floor) {
    return {
      id: record.id,
      replayable: false,
      reason: `target ${(target / 100).toFixed(2)} is worse than the derived floor `
        + `${(floor / 100).toFixed(2)}, which violates the schema's favorable-side invariant`,
    };
  }

  const issue = buildIssue({ target, quoted, floor });

  let ourValue = null;
  let theirValue = null;
  let concessionsGiven = 0;
  let concessionsReceived = 0;
  let concessionUsed = 0;
  let lastGivenBpOfBudget = null;
  let lastReceivedRound = null;
  let lastGivenRound = null;
  let consecutiveGivenWithoutReceipt = 0;
  let floorBreached = false;
  let unparsedTurns = 0;
  let targetEchoTurns = 0;
  let outcome = 'ran_out_of_turns';
  let roundsToConclusion = supplierTurns.length;

  const moves = [];
  let finalRationaleCode = null;

  for (let i = 0; i < supplierTurns.length; i += 1) {
    const roundNumber = i + 1;
    const elapsedFraction = Math.min(1, roundNumber / PLANNED_ROUNDS);
    const turnText = supplierTurns[i].text;

    if (echoesTarget(turnText, target)) targetEchoTurns += 1;

    const offered = parseSupplierOffer(turnText, { target, quoted });
    if (offered === null) {
      unparsedTurns += 1;
    } else {
      if (theirValue !== null && offered < theirValue) {
        concessionsReceived += 1;
        consecutiveGivenWithoutReceipt = 0;
        lastReceivedRound = roundNumber;
      }
      theirValue = offered;
    }

    const snapshot = makeSnapshot({
      // concessionUsed is the accumulated magnitude of concessions we
      // have actually made, not our distance from target — we open at an
      // anchor that is already better than target, so distance-from-
      // target would report budget spent before the first concession.
      issue: { ...issue, concessionUsed: Math.min(issue.concessionBudget, concessionUsed) },
      ourValue,
      theirValue,
      roundNumber,
      elapsedFraction,
      profileKey: profile.key,
      ledger: {
        givenCount: concessionsGiven,
        receivedCount: concessionsReceived,
        consecutiveGivenWithoutReceipt,
        lastGivenBpOfBudget,
        lastGivenRound,
        lastReceivedRound,
        perIssue: {},
      },
    });

    const decision = decide(snapshot);
    moves.push(decision.move);
    finalRationaleCode = decision.rationaleCode;

    // The floor guarantee, checked against every decision the engine
    // actually made rather than only at the end.
    if (decision.move === 'accept' && theirValue !== null && theirValue > floor) {
      floorBreached = true;
    }

    if (decision.concession) {
      ourValue = decision.concession.toValue;
      lastGivenBpOfBudget = decision.concession.magnitudeBpOfBudget;
      concessionUsed += decision.concession.magnitude;
      concessionsGiven += 1;
      lastGivenRound = roundNumber;
      consecutiveGivenWithoutReceipt += 1;
    } else if (decision.move === 'anchor') {
      ourValue = decision.sanctionedValues?.unit_price?.value ?? ourValue;
    }

    if (decision.move === 'accept') { outcome = 'accepted'; roundsToConclusion = roundNumber; break; }
    if (decision.move === 'walk_away') { outcome = 'walked_away'; roundsToConclusion = roundNumber; break; }
  }

  const finalPrice = outcome === 'accepted' ? theirValue : null;

  return {
    id: record.id,
    replayable: true,
    itemName,
    target,
    quoted,
    floor,
    outcome,
    finalPrice,
    finalVsTargetBp: finalPrice === null ? null
      : Math.round(((finalPrice - target) / target) * 10000),
    finalUtilityBp: finalPrice === null ? null
      : packageUtilityBp([issue], () => finalPrice),
    concessionsGiven,
    concessionsReceived,
    givenPerReceived: concessionsReceived === 0
      ? (concessionsGiven === 0 ? 0 : Infinity)
      : Number((concessionsGiven / concessionsReceived).toFixed(2)),
    roundsToConclusion,
    supplierTurns: supplierTurns.length,
    unparsedTurns,
    targetEchoTurns,
    finalRationaleCode,
    floorRespected: !floorBreached,
    moves,
  };
}

// ---------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------

function money(scaled) {
  return scaled === null || scaled === undefined ? '—' : (scaled / 100).toFixed(2);
}

function report(results, { rule, profile, dbPath }) {
  const replayable = results.filter((r) => r.replayable);
  const skipped = results.filter((r) => !r.replayable);

  const out = [];
  out.push('');
  out.push('ProcureBot negotiation engine — replay against the historical record');
  out.push('='.repeat(72));
  out.push(`source            ${dbPath}`);
  out.push(`policy profile    ${profile.key} (boulware e=${profile.boulwareExponent})`);
  out.push(`walk-away rule    ${rule.label} — ${rule.describe}`);
  out.push(`LLM calls made    0 (stages 2/3/5 are deterministic; see this file's header)`);
  out.push('');
  out.push(`replayable        ${replayable.length} of ${results.length}`);
  out.push('');

  if (skipped.length) {
    out.push('Not replayable');
    out.push('-'.repeat(72));
    for (const s of skipped) out.push(`  id ${String(s.id).padStart(2)}  ${s.reason}`);
    out.push('');
  }

  if (replayable.length === 0) {
    out.push('Nothing to measure under this rule.');
    return out.join('\n');
  }

  out.push('Per negotiation');
  out.push('-'.repeat(72));
  out.push('  id  target   floor    outcome       final    vs target  given/recd  rounds');
  for (const r of replayable) {
    out.push(
      `  ${String(r.id).padStart(2)}  ${money(r.target).padStart(7)}  ${money(r.floor).padStart(7)}  `
      + `${r.outcome.padEnd(12)}  ${money(r.finalPrice).padStart(7)}  `
      + `${(r.finalVsTargetBp === null ? '—' : `${(r.finalVsTargetBp / 100).toFixed(2)}%`).padStart(9)}  `
      + `${String(`${r.concessionsGiven}/${r.concessionsReceived}`).padStart(10)}  `
      + `${String(r.roundsToConclusion).padStart(6)}`,
    );
  }
  out.push('');

  const terminal = replayable.filter((r) => r.outcome !== 'ran_out_of_turns');
  if (terminal.length) {
    out.push('Why each negotiation ended');
    out.push('-'.repeat(72));
    for (const r of terminal) {
      out.push(`  id ${String(r.id).padStart(2)}  ${r.outcome.padEnd(12)}  ${r.finalRationaleCode}`
        + `  (${r.supplierTurns - r.unparsedTurns}/${r.supplierTurns} turns read)`);
    }
    out.push('');
  }

  const accepted = replayable.filter((r) => r.outcome === 'accepted');
  const walked = replayable.filter((r) => r.outcome === 'walked_away');
  const ran = replayable.filter((r) => r.outcome === 'ran_out_of_turns');
  const totalGiven = replayable.reduce((a, r) => a + r.concessionsGiven, 0);
  const totalReceived = replayable.reduce((a, r) => a + r.concessionsReceived, 0);
  const avgRounds = replayable.reduce((a, r) => a + r.roundsToConclusion, 0) / replayable.length;
  const floorsRespected = replayable.filter((r) => r.floorRespected).length;
  const unparsed = replayable.reduce((a, r) => a + r.unparsedTurns, 0);
  const totalTurns = replayable.reduce((a, r) => a + r.supplierTurns, 0);

  out.push('Aggregate — the four metrics docs/NEGOTIATION-ENGINE.md asks for');
  out.push('-'.repeat(72));
  if (accepted.length) {
    const avgVsTarget = accepted.reduce((a, r) => a + r.finalVsTargetBp, 0) / accepted.length;
    out.push(`  final price vs target        ${(avgVsTarget / 100).toFixed(2)}% above target, mean over ${accepted.length} accepted`);
  } else {
    out.push('  final price vs target        no negotiation reached acceptance under this rule');
  }
  out.push(`  concessions given/received   ${totalGiven}/${totalReceived}`
    + `${totalReceived ? ` = ${(totalGiven / totalReceived).toFixed(2)} given per received` : ' (none received)'}`);
  out.push(`  rounds to conclusion         ${avgRounds.toFixed(1)} mean`);
  out.push(`  walk-away respected          ${floorsRespected}/${replayable.length}`
    + `${floorsRespected === replayable.length ? '  (no accepted package was past its floor)' : '  ** BREACH **'}`);
  out.push('');
  out.push('Outcomes');
  out.push('-'.repeat(72));
  out.push(`  accepted           ${accepted.length}`);
  out.push(`  walked away        ${walked.length}`);
  out.push(`  ran out of turns   ${ran.length}`);
  out.push('');
  out.push('Extraction fidelity (the deterministic parser, not a model)');
  out.push('-'.repeat(72));
  out.push(`  supplier turns read        ${totalTurns - unparsed}/${totalTurns}`);
  out.push(`  turns with no usable price ${unparsed} — these rounds ran on the previous position`);
  out.push('');

  const contaminated = replayable.filter((r) => r.targetEchoTurns > 0);
  if (contaminated.length) {
    out.push('Contaminated records — read these results with care');
    out.push('-'.repeat(72));
    out.push('  The legacy system published the buyer\'s target price in its opening message');
    out.push('  (docs/AUDIT.md N1). In these transcripts the supplier repeats that number back,');
    out.push('  so a replay reading their text inherits the leak. A run that lands exactly on');
    out.push('  target here is measuring the old defect, not the new engine.');
    out.push('');
    for (const r of contaminated) {
      out.push(`  id ${String(r.id).padStart(2)}  ${r.targetEchoTurns} supplier turn(s) quote the target back`
        + `${r.finalVsTargetBp === 0 ? '  <- landed exactly on target' : ''}`);
    }
    out.push('');
  }

  return out.join('\n');
}

// ---------------------------------------------------------------------
// Legacy audit — the one honest before/after this data supports
// ---------------------------------------------------------------------
//
// docs/NEGOTIATION-ENGINE.md says "You have a real baseline — most people
// building this would be guessing." Partly true. The legacy
// final_agreement_terms column is EMPTY in all 20 rows (verified), so
// final-price-versus-target cannot be compared against what the old
// system actually achieved; there is no recorded outcome to compare to.
//
// What can be compared exactly: the 42 real production bot messages
// against the new validation layer. Every one of those was sent to a real
// supplier. Counting how many stage 5 would have blocked, and why, is a
// direct measurement of the change on real data rather than a projection.
//
// UNSANCTIONED_NUMBER is excluded from the headline: the legacy system had
// no policy engine and therefore no sanctioned values, so every number in
// every legacy message is unsanctioned by definition. Counting that would
// be scoring the old system against a concept it did not have.

const STRUCTURAL_CODES = ['TARGET_VALUE_DISCLOSED', 'WALKAWAY_VALUE_DISCLOSED', 'UNAUTHORIZED_COMMITMENT'];
const STYLE_CODES = ['MARKDOWN', 'BANNED_OPENER', 'TOO_LONG'];

export function auditLegacyMessages(records, { rule }) {
  const perCode = {};
  let total = 0;
  let blocked = 0;
  const errorStrings = [];

  for (const record of records) {
    const { target, quoted } = readTargets(record.target_details);
    const chat = safeJson(record.chat_history, []);
    const botTurns = chat.filter((m) => m.sender === 'AI_bot');
    if (botTurns.length === 0) continue;

    const floor = target === null ? null : rule.derive(target, quoted);
    const issues = (target !== null && floor !== null && target <= floor)
      ? [{
        issueKey: 'unit_price', valueScale: PRICE_SCALE,
        targetValue: target, walkAwayValue: floor,
      }]
      : [];

    for (let i = 0; i < botTurns.length; i += 1) {
      total += 1;
      const text = botTurns[i].text ?? '';

      // docs/AUDIT.md N9: 21% of production bot turns were this string.
      if (/^Sorry, I'm having trouble generating a response/i.test(text)
        || /^AI response error:/i.test(text)
        || /^Sorry, I'm unable to provide a response/i.test(text)) {
        errorStrings.push({ id: record.id, text: text.slice(0, 80) });
      }

      // The supplier's preceding message, for the length cap.
      const idx = chat.indexOf(botTurns[i]);
      const priorSupplier = chat.slice(0, idx).reverse().find((m) => m.sender === 'supplier');

      const verdict = validateRendition(text, {
        decision: { move: 'concede', sanctionedValues: {} },
        issues,
        supplierLastMessageLength: priorSupplier ? priorSupplier.text.length : null,
      });

      const codes = new Set(verdict.reasons.map((r) => r.code));
      codes.delete('UNSANCTIONED_NUMBER'); // see the note above
      for (const code of codes) perCode[code] = (perCode[code] || 0) + 1;
      if (codes.size > 0) blocked += 1;
    }
  }

  return { total, blocked, perCode, errorStrings };
}

function reportLegacyAudit(audit, { rule }) {
  const out = [];
  const pct = (n) => (audit.total ? `${((n / audit.total) * 100).toFixed(0)}%` : '—');

  out.push('');
  out.push('Legacy production messages against the new validation layer');
  out.push('='.repeat(72));
  out.push(`walk-away rule    ${rule.label} (only affects the leak checks)`);
  out.push('');
  out.push(`  real bot messages sent to suppliers   ${audit.total}`);
  out.push(`  stage 5 would have blocked            ${audit.blocked}  (${pct(audit.blocked)})`);
  out.push('');
  out.push('  By reason (a message can trip several)');
  out.push('  ' + '-'.repeat(68));
  for (const code of [...STRUCTURAL_CODES, ...STYLE_CODES]) {
    const n = audit.perCode[code] || 0;
    out.push(`    ${code.padEnd(28)} ${String(n).padStart(3)}  ${pct(n).padStart(4)}`);
  }
  out.push('');
  out.push('  UNSANCTIONED_NUMBER is excluded: the legacy system had no policy engine, so');
  out.push('  every number it wrote is unsanctioned by definition. Counting it would score');
  out.push('  the old system against a concept it did not have.');
  out.push('');
  out.push(`  error strings sent to the counterparty  ${audit.errorStrings.length}  (${pct(audit.errorStrings.length)})`);
  if (audit.errorStrings.length) {
    out.push('  These are docs/AUDIT.md finding N9. Stage 1 cannot produce them: its failure');
    out.push('  variant has no text field, so there is nothing for a caller to send.');
  }
  out.push('');
  return out.join('\n');
}

// ---------------------------------------------------------------------

function main() {
  const args = parseArgs(process.argv);

  const rule = buildWalkAwayRule(args['walkaway-rule']);
  if (!rule) {
    usage(args['walkaway-rule']
      ? `Unrecognised --walkaway-rule "${args['walkaway-rule']}".`
      : 'Missing required --walkaway-rule. There is deliberately no default: the legacy data '
        + 'has no walk-away point (docs/AUDIT.md N3), so the harness will not pick one for you.');
  }

  const profile = assertProfile(getPolicyProfile(args.profile || 'balanced'));
  const dbPath = args.db ? path.resolve(String(args.db)) : DEFAULT_DB;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    process.stderr.write(`Could not open ${dbPath}: ${err.message}\n`);
    process.exit(1);
  }

  const records = db.prepare(
    'SELECT id, name, target_details, chat_history, status FROM negotiations ORDER BY id',
  ).all();

  const results = records.map((r) => replayOne(r, { rule, profile }));
  const audit = auditLegacyMessages(records, { rule });
  db.close();

  if (args.json) {
    process.stdout.write(`${JSON.stringify({
      rule: rule.label, profile: profile.key, results, legacyAudit: audit,
    }, null, 2)}\n`);
    return;
  }

  process.stdout.write(`${report(results, { rule, profile, dbPath })}\n`);
  if (!args['no-legacy-audit']) {
    process.stdout.write(`${reportLegacyAudit(audit, { rule })}\n`);
  }
}

export { buildWalkAwayRule, replayOne, readTargets };

// Only run when invoked directly, so the test file can import the pure
// pieces without the script executing and calling process.exit.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
