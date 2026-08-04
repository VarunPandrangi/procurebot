// apps/web/src/lib/format.test.js
//
// The rules that decide what a buyer sees, tested without mounting
// anything. Two of these matter more than the rest: scaled-integer
// formatting (a wrong decimal point is a wrong price) and state
// derivation (which decides whether the most important state in the
// product is shown at all).

import { describe, test, expect } from 'vitest';
import {
  formatScaled,
  formatMoney,
  formatBp,
  formatSignedBp,
  gapBpFromTarget,
  timeAgo,
  countdownTo,
  deadlineLabel,
  deriveState,
  escalationCopy,
  moveLabel,
  STALLED_AFTER_MS,
} from './format.js';

describe('formatScaled', () => {
  test('places the decimal point from valueScale', () => {
    expect(formatScaled(10875, 2)).toBe('108.75');
    expect(formatScaled(1087500, 4)).toBe('108.7500');
    expect(formatScaled(45, 0)).toBe('45');
  });

  test('groups thousands', () => {
    expect(formatScaled(2100000, 2)).toBe('21,000.00');
    expect(formatScaled(123456789, 2)).toBe('1,234,567.89');
  });

  test('pads a value smaller than its own scale', () => {
    // 5 at scale 2 is 0.05, not 5.00 — the classic off-by-a-shift bug.
    expect(formatScaled(5, 2)).toBe('0.05');
    expect(formatScaled(50, 2)).toBe('0.50');
  });

  test('avoids float error, which is the whole reason the API stores integers', () => {
    // value/10**scale would give 108.74999999999999 for some of these.
    expect(formatScaled(10875, 2)).toBe('108.75');
    expect(formatScaled(1, 8)).toBe('0.00000001');
    expect(formatScaled(999999999999, 2)).toBe('9,999,999,999.99');
  });

  test('handles negatives and null', () => {
    expect(formatScaled(-10875, 2)).toBe('-108.75');
    expect(formatScaled(null, 2)).toBeNull();
    expect(formatScaled(undefined, 2)).toBeNull();
  });

  test('formatMoney appends the currency code', () => {
    expect(formatMoney(10875, 2, 'INR')).toBe('108.75 INR');
    expect(formatMoney(10875, 2, null)).toBe('108.75');
  });
});

describe('basis points', () => {
  test('formatBp renders two decimals of percent', () => {
    expect(formatBp(1250)).toBe('12.50%');
    expect(formatBp(0)).toBe('0.00%');
  });

  test('formatSignedBp always prints the sign, so direction never rests on colour', () => {
    expect(formatSignedBp(150)).toBe('+1.50%');
    expect(formatSignedBp(-150)).toBe('-1.50%');
  });

  test('gapBpFromTarget makes "worse" positive in both directions', () => {
    // lower_is_better: paying more than target is worse.
    expect(gapBpFromTarget(11000, 10000, 'lower_is_better')).toBe(1000);
    expect(gapBpFromTarget(9000, 10000, 'lower_is_better')).toBe(-1000);
    // higher_is_better: getting less than target is worse.
    expect(gapBpFromTarget(50, 60, 'higher_is_better')).toBeGreaterThan(0);
    expect(gapBpFromTarget(70, 60, 'higher_is_better')).toBeLessThan(0);
  });
});

describe('time', () => {
  const now = new Date('2026-08-03T12:00:00Z').getTime();

  test('timeAgo is compact', () => {
    expect(timeAgo(new Date(now - 30 * 1000).toISOString(), now)).toBe('just now');
    expect(timeAgo(new Date(now - 4 * 60 * 1000).toISOString(), now)).toBe('4m ago');
    expect(timeAgo(new Date(now - 3 * 3600 * 1000).toISOString(), now)).toBe('3h ago');
    expect(timeAgo(new Date(now - 2 * 86400 * 1000).toISOString(), now)).toBe('2d ago');
  });

  test('countdownTo counts down and returns null once elapsed', () => {
    expect(countdownTo(new Date(now + 83 * 1000).toISOString(), now)).toBe('1:23');
    expect(countdownTo(new Date(now + 7 * 1000).toISOString(), now)).toBe('0:07');
    expect(countdownTo(new Date(now - 1000).toISOString(), now)).toBeNull();
  });

  test('deadlineLabel says overdue rather than a negative number', () => {
    expect(deadlineLabel(new Date(now + 6 * 86400 * 1000).toISOString(), now)).toBe('in 6d');
    expect(deadlineLabel(new Date(now + 4 * 3600 * 1000).toISOString(), now)).toBe('in 4h');
    expect(deadlineLabel(new Date(now - 1000).toISOString(), now)).toBe('overdue');
  });
});

describe('deriveState', () => {
  const now = Date.now();

  test('maps the plain statuses', () => {
    expect(deriveState({ status: 'draft' }).key).toBe('draft');
    expect(deriveState({ status: 'awaiting_supplier' }).key).toBe('awaiting');
    expect(deriveState({ status: 'active' }).key).toBe('live');
  });

  test('closed splits on outcomeReason — walked away is not concluded', () => {
    expect(deriveState({ status: 'closed', outcomeReason: 'concluded' })).toMatchObject({
      key: 'concluded', label: 'Concluded',
    });
    expect(deriveState({ status: 'closed', outcomeReason: 'walked_away' })).toMatchObject({
      key: 'walked', label: 'Walked away',
    });
    expect(deriveState({ status: 'closed', outcomeReason: 'expired' }).label).toBe('Expired');
  });

  test('escalated outranks a pending reply', () => {
    // If the bot has stopped and wants a human, that is the fact worth
    // showing — not that something is also scheduled.
    const state = deriveState({
      status: 'escalated',
      pendingReplyAt: new Date(now + 60_000).toISOString(),
    }, { now });
    expect(state.key).toBe('escalated');
    expect(state.urgent).toBe(true);
  });

  test('escalated outranks a stalled supplier', () => {
    const state = deriveState({ status: 'escalated' }, {
      now,
      lastSupplierMessageAt: new Date(now - 10 * 86400 * 1000).toISOString(),
    });
    expect(state.key).toBe('escalated');
  });

  test('escalatedAt alone is enough, even if status lags', () => {
    const state = deriveState({ status: 'active', escalatedAt: new Date().toISOString() }, { now });
    expect(state.key).toBe('escalated');
  });

  test('closed outranks escalated — a finished negotiation does not need you', () => {
    const state = deriveState({
      status: 'closed', outcomeReason: 'concluded', escalatedAt: new Date().toISOString(),
    }, { now });
    expect(state.key).toBe('concluded');
  });

  test('a future pendingReplyAt reads as replying; a past one does not', () => {
    expect(deriveState({ status: 'active', pendingReplyAt: new Date(now + 60_000).toISOString() }, { now }))
      .toMatchObject({ key: 'live', label: 'Replying', pending: true });
    expect(deriveState({ status: 'active', pendingReplyAt: new Date(now - 60_000).toISOString() }, { now }).label)
      .toBe('Live');
  });

  test('silence past the threshold reads as stalled', () => {
    const quiet = new Date(now - STALLED_AFTER_MS - 1000).toISOString();
    expect(deriveState({ status: 'active' }, { now, lastSupplierMessageAt: quiet }).key).toBe('stalled');

    const recent = new Date(now - 60_000).toISOString();
    expect(deriveState({ status: 'active' }, { now, lastSupplierMessageAt: recent }).key).toBe('live');
  });

  test('every state maps to a distinct key, so the shapes never collide', () => {
    const keys = new Set([
      deriveState({ status: 'draft' }).key,
      deriveState({ status: 'awaiting_supplier' }).key,
      deriveState({ status: 'active' }).key,
      deriveState({ status: 'active' }, { now, lastSupplierMessageAt: new Date(0).toISOString() }).key,
      deriveState({ status: 'escalated' }).key,
      deriveState({ status: 'closed', outcomeReason: 'concluded' }).key,
      deriveState({ status: 'closed', outcomeReason: 'walked_away' }).key,
    ]);
    // draft, awaiting, live, stalled, escalated, concluded, walked
    expect(keys.size).toBe(7);
    expect(keys).toContain('escalated');
    expect(keys).toContain('walked');
  });
});

describe('escalationCopy', () => {
  test('every variant leads with the fact that nothing was sent', () => {
    for (const reason of ['extraction_failed', 'policy_undecided', 'render_failed', 'anything_else']) {
      const copy = escalationCopy(reason, {});
      expect(copy.body.toLowerCase(), reason).toContain('nothing was sent');
    }
  });

  test('render_failed names the move the bot had decided on', () => {
    const copy = escalationCopy('render_failed', { move: 'deadline_pressure', attempts: 3 });
    expect(copy.title).toContain('deadline pressure');
    expect(copy.body).toContain('3 attempts');
  });

  test('extraction_failed surfaces the error code for the buyer to report', () => {
    const copy = escalationCopy('extraction_failed', { errorCode: 'LLM_NO_KEY' });
    expect(copy.detail).toContain('LLM_NO_KEY');
  });

  test('an unknown reason still produces safe, specific copy', () => {
    const copy = escalationCopy('something_new', {});
    expect(copy.title).toBeTruthy();
    expect(copy.body).toContain('Nothing was sent');
  });
});

describe('moveLabel', () => {
  test('translates policy moves into buyer language', () => {
    expect(moveLabel('walk_away')).toBe('walked away');
    expect(moveLabel('deadline_pressure')).toBe('pressed on time');
    expect(moveLabel('bundle')).toBe('offered alternatives');
  });

  test('degrades gracefully for a move it has not been taught', () => {
    expect(moveLabel('brand_new_move')).toBe('brand new move');
    expect(moveLabel(undefined)).toBe('');
  });
});
