// apps/api/test/validation.test.js
//
// Stage [5]. Pure — no database, no LLM.
//
// The brief names one of these explicitly ("Validator catches a rendered
// target price"), and it is the single most valuable check in the file:
// docs/AUDIT.md N1 measured the legacy system publishing the buyer's
// target price in its opening message, and calls that one defect probably
// more expensive than every other finding combined.

import { describe, test, expect } from 'vitest';
import {
  validateRendition,
  renderVariants,
  exactVariants,
  extractNumbers,
  LENGTH_MULTIPLIER,
  MIN_LENGTH_ALLOWANCE,
} from '../services/validation/index.js';

const priceIssue = {
  issueKey: 'unit_price',
  valueKind: 'money',
  direction: 'lower_is_better',
  currency: 'INR',
  valueScale: 2,
  targetValue: 10875,      // 108.75
  walkAwayValue: 11500,    // 115.00
};

// A decision sanctioning 109.50 and nothing else.
const decision = {
  move: 'concede',
  sanctionedValues: {
    unit_price: { value: 10950, valueScale: 2, currency: 'INR', direction: 'lower_is_better' },
  },
};

function check(text, overrides = {}) {
  return validateRendition(text, { decision, issues: [priceIssue], ...overrides });
}

function codes(result) {
  return result.reasons.map((r) => r.code);
}

describe('renderVariants (leak detection — generous by design)', () => {
  test('covers decimal, rounded and grouped forms of a scaled integer', () => {
    const v = renderVariants(10875, 2);
    expect(v).toContain('108.75');
    expect(v).toContain('108.8');
    expect(v).toContain('109');
  });

  test('covers Indian grouping, which the legacy data is full of', () => {
    const v = renderVariants(10875000, 2);
    expect(v).toContain('108750');
    expect(v).toContain('1,08,750');
    expect(v).toContain('108,750');
  });
});

describe('exactVariants (allow list — strict by design)', () => {
  test('excludes rounded forms, so rounding is governed only by the tolerance knob', () => {
    const v = exactVariants(10950, 2);
    expect(v).toContain('109.5');
    expect(v).toContain('109.50');
    expect(v).not.toContain('110');
  });

  test('a rounded target is still caught as a leak even though it is not an allowed form', () => {
    // The asymmetry is the point: generous when detecting disclosure,
    // strict when permitting a number.
    expect(renderVariants(10875, 2)).toContain('109');
    expect(exactVariants(10875, 2)).not.toContain('109');
  });
});

describe('extractNumbers', () => {
  test('finds grouped and decimal numbers', () => {
    const nums = extractNumbers('We can do 1,08,750.50 on 30 day terms');
    expect(nums.map((n) => n.value)).toEqual([108750.5, 30]);
  });
});

describe('the target price must never reach the supplier', () => {
  test('rejects a rendition containing the target', () => {
    const r = check('Our position is 108.75 per kg and we need movement from you.');
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain('TARGET_VALUE_DISCLOSED');
  });

  test('rejects the target written with Indian grouping', () => {
    const bigTarget = { ...priceIssue, targetValue: 10875000, walkAwayValue: 11500000 };
    const r = validateRendition('We are looking at 1,08,750 for this lot.', {
      decision, issues: [bigTarget],
    });
    expect(codes(r)).toContain('TARGET_VALUE_DISCLOSED');
  });

  test('rejects a rendition containing the walk-away point', () => {
    const r = check('We could stretch to 115.00 but no further.');
    expect(codes(r)).toContain('WALKAWAY_VALUE_DISCLOSED');
  });

  test('accepts the sanctioned number alone', () => {
    const r = check('We can move to 109.50 if you can hold delivery to next week. Can you?');
    expect(r.ok).toBe(true);
  });
});

describe('unsanctioned numbers', () => {
  test('rejects a number the policy did not authorise', () => {
    const r = check('We can move to 109.50, and we would also want 12 units free. Workable?');
    expect(codes(r)).toContain('UNSANCTIONED_NUMBER');
  });

  test('permits the supplier\'s own number to be quoted back', () => {
    const r = check('You said 120.00 — we can go to 109.50. Where does that leave us?', {
      quotableValues: [{ value: 12000, valueScale: 2 }],
    });
    expect(r.ok).toBe(true);
  });

  test('a rounded rendering is rejected at zero tolerance and permitted when tolerance allows it', () => {
    const strict = check('We can do about 110 on this. Does that work?');
    expect(codes(strict)).toContain('UNSANCTIONED_NUMBER');

    const lenient = check('We can do about 110 on this. Does that work?', { numberToleranceBp: 100 });
    expect(lenient.ok).toBe(true);
  });
});

describe('style constraints, each from a measured production failure', () => {
  test('rejects markdown — 74% of production messages had it', () => {
    expect(codes(check('**Price**: 109.50. Can you meet that?'))).toContain('MARKDOWN');
    expect(codes(check('Here is where we are:\n- 109.50\nWorkable?'))).toContain('MARKDOWN');
    expect(codes(check('Options:\n1. 109.50\nWhich suits?'))).toContain('MARKDOWN');
  });

  test('rejects gratitude openers — 43% of production messages had one', () => {
    for (const opener of [
      'Thank you for the revised quote, we can do 109.50. Agreed?',
      'We appreciate the detail. 109.50 works. Can you confirm?',
      'We understand your position, but 109.50 is where we are. Yes?',
    ]) {
      expect(codes(check(opener)), opener).toContain('BANNED_OPENER');
    }
  });

  test('permits a gratitude word that is not the opener', () => {
    const r = check('That helps. We can do 109.50, and thank you for moving. Can you confirm?');
    expect(codes(r)).not.toContain('BANNED_OPENER');
  });

  test('catches a gratitude opener wrapped in markdown decoration', () => {
    // Caught by test/rendering.test.js: this tripped only MARKDOWN, so a
    // regeneration that dropped the asterisks would have passed with the
    // tell intact.
    expect(codes(check('**Thank you for** the revised quote. We can do 109.50.')))
      .toContain('BANNED_OPENER');
    expect(codes(check('> We appreciate the detail. 109.50 works.')))
      .toContain('BANNED_OPENER');
  });

  test('rejects a message longer than twice the supplier\'s — they averaged 70 chars, the bot 656', () => {
    // Roughly the production average the audit measured, against a
    // supplier message of exactly the production average.
    const long = 'We have reviewed your revised proposal in detail and considered the '
      + 'implications for our production schedule across the coming quarter, and having '
      + 'done so we would like to move to 109.50 on this line, subject to the delivery '
      + 'window we discussed earlier remaining unchanged. Does that work for you?';
    expect(long.length).toBeGreaterThan(140);
    const r = check(long, { supplierLastMessageLength: 70 });
    expect(codes(r)).toContain('TOO_LONG');
  });

  test('for a supplier message of the measured average, the cap is exactly 2x with no floor relief', () => {
    // MIN_LENGTH_ALLOWANCE is set to 2x the 70-char supplier average
    // precisely so it does not quietly widen the cap for typical traffic.
    expect(MIN_LENGTH_ALLOWANCE).toBe(70 * LENGTH_MULTIPLIER);
  });

  test('the length cap has a floor so a two-word supplier message does not force a two-word reply', () => {
    const reply = 'We can move to 109.50 if delivery holds. Can you confirm that?';
    expect(reply.length).toBeLessThan(MIN_LENGTH_ALLOWANCE);
    const r = check(reply, { supplierLastMessageLength: 2 });
    expect(codes(r)).not.toContain('TOO_LONG');
  });

  test('the cap is the stated multiple of the supplier\'s length once that exceeds the floor', () => {
    const supplierLen = 400;
    const justUnder = `${'a '.repeat(380)}109.50 ok?`;
    expect(justUnder.length).toBeLessThan(supplierLen * LENGTH_MULTIPLIER);
    expect(codes(check(justUnder, { supplierLastMessageLength: supplierLen }))).not.toContain('TOO_LONG');
  });
});

describe('unauthorized commitment', () => {
  test('rejects acceptance language when the move is not accept', () => {
    for (const text of [
      'We accept 109.50.',
      'We agree to 109.50 on those terms.',
      'Deal at 109.50.',
      'Please proceed at 109.50.',
      'We can confirm 109.50 and issue the PO.',
    ]) {
      expect(codes(check(text)), text).toContain('UNAUTHORIZED_COMMITMENT');
    }
  });

  test('permits the same language when policy actually chose accept', () => {
    const acceptDecision = { ...decision, move: 'accept' };
    const r = validateRendition('We accept 109.50 on those terms.', {
      decision: acceptDecision, issues: [priceIssue],
    });
    expect(codes(r)).not.toContain('UNAUTHORIZED_COMMITMENT');
  });

  test('the legacy capitulation sentence is unsendable', () => {
    // docs/AUDIT.md N5, verbatim from the legacy prompt. It leaks nothing
    // by itself, but it commits without authorisation and quotes a number
    // policy never sanctioned.
    const legacy = 'We understand your position. To close this deal now, we can agree to your '
      + 'final price of 118.00. In return we require an additional 15 days of payment terms.';
    const r = check(legacy, { supplierLastMessageLength: 70 });
    expect(r.ok).toBe(false);
    expect(codes(r)).toEqual(expect.arrayContaining([
      'BANNED_OPENER', 'UNSANCTIONED_NUMBER', 'UNAUTHORIZED_COMMITMENT',
    ]));
  });
});

describe('result shape', () => {
  test('an empty rendition is rejected', () => {
    expect(check('   ').ok).toBe(false);
    expect(codes(check('   '))).toEqual(['EMPTY']);
  });

  test('reasons accumulate rather than short-circuiting — every reason is stored for debugging', () => {
    const r = check('**Thank you for** the note, we accept 999.99.', { supplierLastMessageLength: 5 });
    expect(r.reasons.length).toBeGreaterThan(2);
    expect(r.ok).toBe(false);
  });

  test('a clean, short, question-ending rendition passes everything', () => {
    const r = check('We can go to 109.50 if freight moves to your side. Can you do that?', {
      supplierLastMessageLength: 60,
    });
    expect(r).toEqual({ ok: true, reasons: [] });
  });
});
