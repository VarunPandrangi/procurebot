// apps/api/services/validation/index.js
//
// Stage [5]. Code only — no LLM call in this directory. Runs after
// generation and before anything is sent.
//
// Built and committed BEFORE stage 4 (rendering), following
// docs/NEGOTIATION-ENGINE.md's own build order: "Validation layer. Ship
// before step 6; it's what makes rendering safe." Rendering imports this;
// the reverse is never true.
//
// Every check here answers a measurement from docs/AUDIT.md §2.3 taken
// against 42 real production bot messages, or a leak from §2.1. The
// numbers in the comments are the measured ones, not estimates.

const MARKDOWN_PATTERNS = [
  { pattern: /\*\*/, label: 'bold' },
  { pattern: /(^|\n)\s*[-*+]\s+/, label: 'bullet list' },
  { pattern: /(^|\n)\s*\d+[.)]\s+/, label: 'numbered list' },
  { pattern: /(^|\n)#{1,6}\s+/, label: 'heading' },
  { pattern: /`/, label: 'code span' },
  { pattern: /(^|\n)\s*\|.*\|/, label: 'table' },
];

/**
 * docs/AUDIT.md §2.3: 18 of 42 production messages (43%) opened with one
 * of these. They are prescribed by the legacy system prompt, which is why
 * they were so uniform.
 */
const BANNED_OPENERS = [
  'thank you for',
  'thanks for',
  'we appreciate',
  'we understand',
  'we acknowledge',
  'i appreciate',
  'i understand',
  'thank you,',
];

/**
 * Language that commits. Permitted only when the policy move actually
 * authorised a commitment — `accept` authorises acceptance, nothing else
 * does. docs/AUDIT.md N5 is the legacy prompt instructing the bot to
 * "agree to your final price" with no upper bound; this is the check that
 * makes such a sentence unsendable unless policy chose it.
 */
const COMMITMENT_PATTERNS = [
  /\bwe accept\b/i,
  /\bwe agree to\b/i,
  /\bwe'?ll take it\b/i,
  /\bdeal\b/i,
  /\bagreed\b/i,
  /\bwe can confirm\b/i,
  /\bissue the (purchase order|po)\b/i,
  /\bplease proceed\b/i,
  /\bthat works for us\b/i,
];

/** Length cap relative to the supplier's own last message. */
export const LENGTH_MULTIPLIER = 2;
/**
 * Floor on the length cap, so a two-word supplier message ("ok?") does
 * not force a two-word reply. Set to 2x the supplier average measured in
 * docs/AUDIT.md §2.3 (70 chars), which means for a typical supplier
 * message the cap is exactly the stated 2x and the floor changes nothing
 * — it only relaxes the cap for messages shorter than average.
 */
export const MIN_LENGTH_ALLOWANCE = 140;

function withGrouping(variants) {
  const out = new Set(variants);
  for (const base of variants) {
    if (!/^\d+(\.\d+)?$/.test(base)) continue;
    const [intPart, frac] = base.split('.');
    // Western (1,234,567) and Indian (12,34,567) grouping — this
    // product's first customers price in rupees and the legacy data is
    // full of "1,08,750".
    const western = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    out.add(frac ? `${western}.${frac}` : western);
    if (intPart.length > 3) {
      const last3 = intPart.slice(-3);
      const rest = intPart.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
      const indian = `${rest},${last3}`;
      out.add(frac ? `${indian}.${frac}` : indian);
    }
  }
  return [...out].filter((v) => v.length > 0);
}

/**
 * Exact ways a sanctioned value may be written. Used for the ALLOW list.
 *
 * Deliberately excludes rounded forms. Rounding is governed by
 * `numberToleranceBp` alone, so "may the bot say 110 when 109.50 was
 * sanctioned" is one explicit, testable knob rather than an accident of
 * which variants this function happened to generate.
 */
export function exactVariants(value, valueScale) {
  const scaled = value / 10 ** valueScale;
  return withGrouping([String(value), scaled.toFixed(valueScale), String(scaled)]);
}

/**
 * Every plausible way a value could be written, INCLUDING rounded forms.
 * Used for LEAK detection, where being generous is the protective
 * direction: a bot that says "about 109" has disclosed a 108.75 target
 * closely enough to cost the buyer money.
 */
export function renderVariants(value, valueScale) {
  const scaled = value / 10 ** valueScale;
  const variants = [String(value), scaled.toFixed(valueScale), String(scaled), String(Math.round(scaled))];
  if (valueScale > 0) {
    variants.push(scaled.toFixed(Math.max(0, valueScale - 1)));
    variants.push(scaled.toFixed(0));
  }
  return withGrouping(variants);
}

/** Numbers the text actually contains, normalised to plain numerics. */
export function extractNumbers(text) {
  const found = [];
  const re = /\d[\d,]*(?:\.\d+)?/g;
  let m = re.exec(text);
  while (m !== null) {
    const cleaned = m[0].replace(/,/g, '');
    const value = Number(cleaned);
    if (Number.isFinite(value)) found.push({ raw: m[0], value, index: m.index });
    m = re.exec(text);
  }
  return found;
}

/**
 * Does the text contain this value as a NUMBER, not as a substring?
 *
 * Substring matching was the first implementation and it was wrong in the
 * expensive direction: the target 108.75 generates the rounded variant
 * "109", which is a substring of the perfectly legitimate sanctioned
 * price "109.50". Every clean message quoting 109.50 was rejected as
 * leaking the target. Comparing tokenised numeric values instead means
 * 109.50 and 109 are simply different numbers, while "1,08,750" and
 * "108750" are correctly the same one.
 */
function containsValueAsNumber(text, value, valueScale) {
  const variantValues = new Set(
    renderVariants(value, valueScale)
      .map((v) => Number(v.replace(/,/g, '')))
      .filter(Number.isFinite),
  );
  return extractNumbers(text).some((n) => variantValues.has(n.value));
}

/**
 * Validate a rendered message against the policy decision that authorised
 * it.
 *
 * @param text            the candidate message
 * @param decision        a stage-3 decision (its sanctionedValues and move)
 * @param issues          current issue rows — the source of target/floor values
 * @param supplierLastMessageLength  for the length cap; null disables it
 * @param quotableValues  numbers the supplier themselves put on the table,
 *                        which the bot may legitimately repeat back
 * @returns {{ok: boolean, reasons: Array<{code, detail}>}}
 */
export function validateRendition(text, {
  decision,
  issues = [],
  supplierLastMessageLength = null,
  quotableValues = [],
  numberToleranceBp = 0,
} = {}) {
  const reasons = [];
  const trimmed = (text ?? '').trim();

  if (trimmed.length === 0) {
    return { ok: false, reasons: [{ code: 'EMPTY', detail: 'The rendition is empty.' }] };
  }

  // ---- Leakage: the target and the walk-away must never appear. ------
  // docs/AUDIT.md N1/N2: the legacy opener published the target price and
  // 52% of bot messages said "our target". These get their own reason
  // codes rather than falling through to UNSANCTIONED_NUMBER because
  // knowing WHICH leak fired is the point of storing rejections.
  // A number the SUPPLIER has already put on the table cannot be leaked
  // by repeating it — they said it first. Without this exemption the bot
  // could never confirm a deal struck at exactly the buyer's target
  // ("agreed at 100.00" would trip TARGET_VALUE_DISCLOSED), which is both
  // the best outcome available and the one moment quoting the number is
  // unavoidable. The exemption is narrow: it applies only to values the
  // caller passes in quotableValues, which the orchestrator populates
  // from the supplier's own extracted position, never from our own.
  const supplierOffered = new Set(quotableValues.map((q) => q.value));

  for (const issue of issues) {
    if (!supplierOffered.has(issue.targetValue)
      && containsValueAsNumber(trimmed, issue.targetValue, issue.valueScale)) {
      reasons.push({ code: 'TARGET_VALUE_DISCLOSED', detail: `${issue.issueKey} target appears in the text` });
    }
    if (!supplierOffered.has(issue.walkAwayValue)
      && containsValueAsNumber(trimmed, issue.walkAwayValue, issue.valueScale)) {
      reasons.push({ code: 'WALKAWAY_VALUE_DISCLOSED', detail: `${issue.issueKey} walk-away appears in the text` });
    }
  }

  // ---- Every number must be sanctioned, quotable, or absent. --------
  const sanctioned = Object.values(decision?.sanctionedValues ?? {});
  const allowed = [];
  for (const s of sanctioned) {
    for (const variant of exactVariants(s.value, s.valueScale)) allowed.push(variant);
  }
  for (const q of quotableValues) {
    for (const variant of exactVariants(q.value, q.valueScale)) allowed.push(variant);
  }

  const allowedNumeric = new Set(allowed.map((a) => Number(a.replace(/,/g, ''))).filter(Number.isFinite));

  for (const num of extractNumbers(trimmed)) {
    if (allowed.includes(num.raw)) continue;
    if (allowedNumeric.has(num.value)) continue;

    // Tolerance is expressed in bp of the sanctioned value so a rounded
    // rendering ("about 109") can be permitted deliberately rather than
    // by accident.
    const within = [...allowedNumeric].some((a) => {
      if (a === 0) return num.value === 0;
      return Math.abs((num.value - a) / a) * 10000 <= numberToleranceBp;
    });
    if (within) continue;

    reasons.push({
      code: 'UNSANCTIONED_NUMBER',
      detail: `"${num.raw}" was not authorised by the policy decision`,
    });
  }

  // ---- Style: markdown, openers, length. ----------------------------
  for (const { pattern, label } of MARKDOWN_PATTERNS) {
    if (pattern.test(trimmed)) {
      reasons.push({ code: 'MARKDOWN', detail: `contains ${label}` });
      break;
    }
  }

  // Decoration is stripped before the opener check so that
  // "**Thank you for** the quote" is caught as the gratitude opener it
  // is. Without this it only tripped MARKDOWN, and a regeneration that
  // merely dropped the asterisks would sail through on the next attempt
  // with the tell intact.
  const lower = trimmed.toLowerCase().replace(/^[\s*_`>#-]+/, '');
  for (const opener of BANNED_OPENERS) {
    if (lower.startsWith(opener)) {
      reasons.push({ code: 'BANNED_OPENER', detail: `opens with "${opener}"` });
      break;
    }
  }

  if (supplierLastMessageLength !== null) {
    const cap = Math.max(MIN_LENGTH_ALLOWANCE, supplierLastMessageLength * LENGTH_MULTIPLIER);
    if (trimmed.length > cap) {
      reasons.push({
        code: 'TOO_LONG',
        detail: `${trimmed.length} chars against a cap of ${cap}`,
      });
    }
  }

  // ---- Commitment the policy did not authorise. ---------------------
  if (decision?.move !== 'accept') {
    for (const pattern of COMMITMENT_PATTERNS) {
      if (pattern.test(trimmed)) {
        reasons.push({
          code: 'UNAUTHORIZED_COMMITMENT',
          detail: `move is "${decision?.move}" but the text commits: ${pattern}`,
        });
        break;
      }
    }
  }

  return { ok: reasons.length === 0, reasons };
}
