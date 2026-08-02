// apps/api/test/replay.test.js
//
// The measurement loop has to be trustworthy before its numbers mean
// anything, so the parts that could silently distort a metric are tested
// directly: the walk-away rule builder (which the report's headline
// depends on), the price parser (which set a nonsense -72% figure on the
// first run before it was tightened), and the invariant that no replayed
// negotiation ever accepts past its floor.
//
// Runs against the real negotiations-backup.db when it is present and
// skips cleanly when it is not, so a checkout without the backup file
// still has a green suite.

import { describe, test, expect } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  parseSupplierOffer,
  echoesTarget,
  buildWalkAwayRule,
  replayOne,
  readTargets,
  auditLegacyMessages,
} from '../scripts/replay.js';
import { getPolicyProfile } from '@procurebot/shared';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.resolve(HERE, '../../../negotiations-backup.db');
const hasDb = existsSync(DB_PATH);

const profile = getPolicyProfile('balanced');

function loadRecords() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const rows = db.prepare('SELECT id, name, target_details, chat_history, status FROM negotiations ORDER BY id').all();
  db.close();
  return rows;
}

describe('walk-away rule builder', () => {
  test('refuses an unrecognised or missing rule rather than picking one', () => {
    expect(buildWalkAwayRule(undefined)).toBeNull();
    expect(buildWalkAwayRule('')).toBeNull();
    expect(buildWalkAwayRule('whatever')).toBeNull();
    expect(buildWalkAwayRule('target-plus-bp:')).toBeNull();
  });

  test('quoted uses the supplier\'s opening number and has no answer without one', () => {
    const rule = buildWalkAwayRule('quoted');
    expect(rule.derive(10000, 12000)).toBe(12000);
    expect(rule.derive(10000, null)).toBeNull();
  });

  test('target-plus-bp worsens the target by the stated basis points', () => {
    const rule = buildWalkAwayRule('target-plus-bp:500');
    expect(rule.derive(10000, null)).toBe(10500);
    expect(rule.derive(20000, 99999)).toBe(21000);
  });
});

describe('the historical price parser', () => {
  const ctx = { target: 9000, quoted: 10000 };

  test('takes the first in-window number, because counters lead with the offer', () => {
    // The exact shape in negotiation 21: the offer leads, the buyer's own
    // number trails. Last-number parsing reads back our own quote.
    expect(parseSupplierOffer('Price per Unit: $95 (instead of your $100)', ctx)).toBe(9500);
  });

  test('ignores numbers outside a plausible price window', () => {
    // Quantities and terms must not be read as prices. "25" against a
    // 100.00 reference produced a fictional 72%-below-target result
    // before the window was tightened.
    expect(parseSupplierOffer('we can ship 1000 pieces in 30 days', ctx)).toBeNull();
    expect(parseSupplierOffer('our net 25 terms stand', ctx)).toBeNull();
  });

  test('reads a bare counter', () => {
    expect(parseSupplierOffer('how about 95?', ctx)).toBe(9500);
    expect(parseSupplierOffer('can we agreen on 92.5?', ctx)).toBe(9250);
  });

  test('returns null when there is no number at all', () => {
    expect(parseSupplierOffer('are we done?', ctx)).toBeNull();
    expect(parseSupplierOffer('', ctx)).toBeNull();
  });
});

describe('target-echo detection', () => {
  test('flags a supplier repeating the buyer\'s leaked target back', () => {
    expect(echoesTarget('We understand your target price of 150 INR/unit', 15000)).toBe(true);
  });

  test('does not flag the same number without the word target', () => {
    expect(echoesTarget('we can do 150 per unit', 15000)).toBe(false);
  });
});

describe.skipIf(!hasDb)('replay against the real historical record', () => {
  test('no replayed negotiation ever accepts a package past its floor, under either rule', () => {
    for (const spec of ['quoted', 'target-plus-bp:500', 'target-plus-bp:1500']) {
      const rule = buildWalkAwayRule(spec);
      const results = loadRecords().map((r) => replayOne(r, { rule, profile }));
      const replayable = results.filter((r) => r.replayable);

      expect(replayable.length, spec).toBeGreaterThan(0);
      for (const r of replayable) {
        expect(r.floorRespected, `${spec} id=${r.id}`).toBe(true);
        if (r.outcome === 'accepted') {
          expect(r.finalPrice, `${spec} id=${r.id}`).toBeLessThanOrEqual(r.floor);
        }
      }
    }
  });

  test('a record whose target is worse than its derived floor is excluded, not clamped', () => {
    // Negotiation 22: target 500.00 against a quote of 100.00. Clamping
    // would invent data; the schema's favorable-side CHECK would reject
    // the row outright.
    const rule = buildWalkAwayRule('quoted');
    const results = loadRecords().map((r) => replayOne(r, { rule, profile }));
    const rec = results.find((r) => r.id === 22);
    expect(rec.replayable).toBe(false);
    expect(rec.reason).toMatch(/favorable-side invariant/);
  });

  test('the replayable set genuinely differs by rule — which is why the rule is required', () => {
    const byQuoted = loadRecords().map((r) => replayOne(r, { rule: buildWalkAwayRule('quoted'), profile }))
      .filter((r) => r.replayable).length;
    const byBp = loadRecords().map((r) => replayOne(r, { rule: buildWalkAwayRule('target-plus-bp:500'), profile }))
      .filter((r) => r.replayable).length;
    expect(byQuoted).not.toBe(byBp);
  });

  test('replay is deterministic — the same inputs give the same outcome every time', () => {
    const rule = buildWalkAwayRule('quoted');
    const once = loadRecords().map((r) => replayOne(r, { rule, profile }));
    const twice = loadRecords().map((r) => replayOne(r, { rule, profile }));
    expect(twice).toEqual(once);
  });

  test('readTargets handles all three legacy target_details shapes', () => {
    const shapes = loadRecords().map((r) => readTargets(r.target_details));
    expect(shapes.some((s) => s.target !== null && s.quoted !== null)).toBe(true); // items
    expect(shapes.some((s) => s.target !== null && s.quoted === null)).toBe(true); // flat
    expect(shapes.every((s) => s.target === null || Number.isFinite(s.target))).toBe(true);
  });
});

describe.skipIf(!hasDb)('legacy audit reproduces the numbers docs/AUDIT.md measured', () => {
  test('finds the same 42 bot messages and the same 21% error-string rate', () => {
    const audit = auditLegacyMessages(loadRecords(), { rule: buildWalkAwayRule('quoted') });

    // docs/AUDIT.md §2: "42 supplier messages, 42 AI_bot messages".
    expect(audit.total).toBe(42);
    // docs/AUDIT.md N9: "9 of 42 bot messages (21%)".
    expect(audit.errorStrings).toHaveLength(9);
  });

  test('independently corroborates the audit\'s style measurements within a few points', () => {
    const audit = auditLegacyMessages(loadRecords(), { rule: buildWalkAwayRule('quoted') });
    const pct = (n) => (n / audit.total) * 100;

    // The audit measured markdown in 74% and gratitude openers in 43%.
    // These detectors are not byte-identical to the audit's, so the
    // assertion is a band rather than an equality — but landing near two
    // independently-derived numbers is the point.
    expect(pct(audit.perCode.MARKDOWN)).toBeGreaterThan(60);
    expect(pct(audit.perCode.MARKDOWN)).toBeLessThan(85);
    expect(pct(audit.perCode.BANNED_OPENER)).toBeGreaterThan(35);
    expect(pct(audit.perCode.BANNED_OPENER)).toBeLessThan(60);
  });

  test('the target leak the audit calls the most expensive defect is detected on real messages', () => {
    const audit = auditLegacyMessages(loadRecords(), { rule: buildWalkAwayRule('quoted') });
    // docs/AUDIT.md N2: "22 of 42 bot messages (52%) contain 'our target'".
    expect(audit.perCode.TARGET_VALUE_DISCLOSED).toBeGreaterThan(0);
  });
});
