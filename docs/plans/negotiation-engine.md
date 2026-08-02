# Negotiation engine — five stages

Implements `docs/NEGOTIATION-ENGINE.md` on the schema that already exists.

## What is already built (verified, not assumed)

`db/schema.js` was designed for this engine in an earlier session. Every table
the five stages need is present and migrated: `negotiation_issues` (target,
walk-away, weight, concession budget, `valueScale`), `extractions` (`rawResponse`,
`promptVersion`, `attempt`, `status`), `policy_decisions` (`move`,
`stateSnapshot`, `sanctionedValues`, `rationaleCode`, `floorCheckPassed`,
`chosenDelaySeconds`), `message_renditions` (`attempt`, `verdict`,
`rejectionReasons`, unique on `(policyDecisionId, attempt)`, attempt capped 1–3),
`concession_ledger` (`direction`, `magnitudeBpOfBudget`, `pairedAsk`,
`reciprocatedById`), and `messages` (`isPending`, `visibleAt`, a CHECK capping
bot delay at 180s). **No migration is required for this work.**

Two things are missing and must be built: `services/llmService.js` is still
legacy CommonJS and `require`s `axios`, which is not in `apps/api/package.json`
— that file throws on import today. And nothing writes `usage_events`, which
`apps/api/CLAUDE.md` calls a revenue bug.

## Stage order — deliberately not the order in the brief

Build **[2] STATE and [3] POLICY first**, before extraction and rendering. They
are the deterministic core, they need no LLM, and they are what the replay
harness measures. Extraction and rendering are the two stages that *can't* be
measured without an API key, and there is no LLM key in `apps/api/.env`
(verified: only `DATABASE_URL` and `APP_DATABASE_URL` are set). Building the
LLM stages first would mean building the unmeasurable parts first.

This ordering is also the doc's own build order (§"Build order", items 3–5).

## [2] STATE — `services/negotiation-state/`

Pure functions over a transaction handle. No LLM, no writes.

`buildState(tx, { orgId, negotiationId })` → the snapshot the policy engine
consumes and `policy_decisions.stateSnapshot` persists verbatim:

- current issues (current version only), each with target / floor / weight /
  budget / used
- our current position and theirs, per issue
- offer history in order
- concession ledger, both directions, with `magnitudeBpOfBudget`
- `roundNumber`, `plannedRounds`, elapsed and remaining time to `deadlineAt`
- supplier claims and stance from the latest extraction
- remaining budget per issue

The snapshot must be complete enough to re-run policy deterministically from
the JSON alone — that is what makes replay real rather than aspirational, and
it is the property `test/policy-determinism` asserts by re-running policy over
a round-tripped snapshot and requiring an identical decision.

## [3] POLICY — `services/policy/`

Deterministic. No LLM. **The function signature takes numbers and state — never
a message string.** That is what makes the adversarial-input test meaningful:
supplier text is not in the argument list, so there is no channel by which it
could reach the floor comparison.

### Utility (`utility-v1`)

Per issue, in basis points, with `refValue = quotedValue ?? walkAwayValue` as
the zero point:

```
u_i(v) = 10000 * (refValue - v) / (refValue - targetValue)      [lower_is_better]
u_i(v) = 10000 * (v - refValue) / (targetValue - refValue)      [higher_is_better]
```

So `u = 10000` at target, `u = 0` at the supplier's opening quote, and `u < 0`
below it. This is the normalization that makes `negotiations.utilityAtAllFloorsBp`
a meaningful number that "may be negative" as its schema comment requires — a
floor set worse than the supplier's own opening quote produces a negative
package utility, which is exactly the misconfiguration the wizard should warn
about. Normalizing to zero-at-floor instead would make that column identically
zero and useless.

Degenerate spans (`refValue == targetValue`, which the legacy importer produces
because it sets `walkAwayValue = targetValue`) are handled explicitly: `u =
10000` when the value is at least as good as target, else `0`. Clamped to
±30000 so bad data can't produce wild numbers.

Package utility = `Σ(weightBp_i · u_i) / Σ(weightBp_i)`, equal weights if the
weights sum to zero.

### Concession schedule — Boulware

`α(t) = (t/T)^e` with `e > 1` (per policy profile; `balanced` = 3). `e > 1` is
what makes this Boulware rather than Conceder: the curve stays near zero for
most of the negotiation and rises only as `t → T`.

Three constraints layer on top, and **one of them genuinely fights the curve**:

1. **Diminishing increments.** Each concession strictly smaller than the last,
   compared via `magnitudeBpOfBudget`. Boulware's cumulative curve *accelerates*
   near the deadline, so the raw step size wants to grow exactly when this rule
   says it must shrink. Resolution: the curve sets the *cumulative* target
   position, the step is `implied − current`, and the step is then clamped to
   strictly below the previous step's `magnitudeBpOfBudget`. The bot therefore
   lags behind its own Boulware curve near the deadline — it ends up *more*
   hawkish than the curve alone, which is the safe direction to err. Documented
   in code, not silently absorbed.
2. **Reciprocity.** Never two consecutive `given` ledger entries with no
   `received` entry between them.
3. **Never free.** Every `concede` carries a `pairedAsk`; the ledger column is
   NOT NULL-checked in code at write time.

### Acceptance

```
thr(t) = floorU + (10000 − floorU) · (1 − t/T)^2
```

High early, decaying to the floor utility at the deadline. Accept only when
**all three** hold: `t ≥ minAcceptRound` (`max(2, ceil(0.2·T))`), every issue is
on the favorable side of its own floor, and package utility ≥ `thr(t)`.

### Walk-away — both rules

- **Per-issue absolute floor.** A plain numeric comparison
  (`isWithinFloor(value, floor, direction)`) that no supplier text can reach.
- **Package utility threshold binding above it.** A package can clear every
  individual floor and still be refused on aggregate utility.

### Move selection, in order

`anchor` → `walk_away` → `accept` → `escalate` → reciprocity `hold`/`probe` →
`bundle` (MESO) → `concede`/`trade` → `deadline_pressure`.

`escalate` is available **only** inside a defined band below the acceptance
threshold — it is the deliberate limited-authority tactic, never a fallback.
When no move is determinable the return type is a *different variant*
(`{ kind: 'review' }`, not a move), persisted as a `policy_decisions` row with
`move = 'needs_human_review'` so the audit trail survives, and the pipeline
refuses to render. There is no stall message.

### MESO

On supplier resistance, generate 2–3 packages of equal utility (within a bp
tolerance) and different shape, by trading budget across issues at matched
utility cost.

## [1] EXTRACT — `services/extraction/`

One LLM call, structured JSON, no prose. Retry once, then `status='failed'`.

**The structural guarantee:** the module's success type carries a parsed payload
and the failure type carries `{ status: 'failed', extractionId }` with *no text
field at all*. There is no code path from this module to a message insert. The
test asserts no bot message row exists after a forced failure — not that the
error string is absent from some content field, which would be the weaker claim.

Writes `usage_events` on every call, success or failure.

## [4] RENDER — `services/rendering/`

One LLM call. Prompt says SAY THIS, not DECIDE THIS. Constraints from the
audit's measured production data: length ≤ 2× the supplier's last message (they
averaged 656 chars against 70), no markdown (74%), no gratitude openers (43%),
end with a question most of the time (7%), varied shape. Randomized
`visible_at` delay up to 180s scaled to the move — the schema CHECK caps it, and
the delay generator must respect the cap by construction, not by luck.

## [5] VALIDATE — `services/validation/`

Code only, no LLM. Rejects on: target or walk-away value present, unsanctioned
number, number outside tolerance, markdown, banned opener, length cap exceeded,
unauthorized commitment. Two attempts, then escalate to the buyer. Every
rejected rendition persists to `message_renditions` with the reasons.

## Replay harness — `scripts/replay.js`

**Reads `negotiations-backup.db` directly.** Not the Postgres import: the dev
database already holds ~1300 test orgs, importing couples the harness to import-
script correctness, and the harness should run for anyone holding the backup
file with no database at all.

**The walk-away rule is a required CLI argument with no default.** The import
script's own header documents that it sets `walkAwayValue = targetValue` and
flags this as something to resolve "before any imported negotiation is used for
real policy replay" — that is exactly this situation. Inventing a rule silently
would manufacture the authoritative-looking data the import script deliberately
refused to manufacture, and every "walk-away respected" figure would measure the
assumption rather than the engine. So:

- `--walkaway-rule=quoted` — floor is the supplier's own opening quote.
- `--walkaway-rule=target-plus-bp:N` — floor is target worsened by N bp.
- Omitted → the harness refuses to run.

The rule and the per-negotiation derived floor are printed in the report so the
numbers are auditable.

**Replayable count is not 20 and the report says so as a first-class line.** From
direct inspection of the file: 8 negotiations are items-shaped with a parseable
numeric target and ≥1 supplier turn (18, 19, 21, 22, 23, 24, 25, 26), 2 are
flat-shaped with a target and supplier turns (9, 10), and 10 are unreplayable —
junk targets (20, 27, 29), zero supplier turns (1, 5, 16, 28), empty targets
(2, 3, 4). Further, id 22 has target ₹500 against a quote of 100, so under
`--walkaway-rule=quoted` it violates the schema's `targetOnFavorableSideOfFloor`
invariant and is excluded with that reason stated. Expected: **7 replayable under
`quoted`, 9 under `target-plus-bp`.** The skip table with per-negotiation reasons
is part of the output.

Metrics: final price vs target, concessions given per concession received,
rounds to conclusion, walk-away respected.

The harness runs **without an LLM**. Historical supplier text is parsed by a
deterministic numeric extractor, so the four headline metrics are pure policy
output. That is not a workaround for the missing API key — it is a direct
demonstration of the architecture's central claim, that strategy is
model-independent.

## Commits

1. `docs` + `packages/shared` negotiation constants (moves, policy profiles)
2. `feat(api): negotiation state` — stage 2 + tests
3. `feat(api): policy engine` — stage 3 + tests
4. `feat(api): extraction` — stage 1, llmService ESM/fetch, usage_events + tests
5. `feat(api): rendering` — stage 4 + tests
6. `feat(api): validation` — stage 5 + tests
7. `feat(api): replay harness` + the measured numbers

## Verification

Per-stage test runs against the real dev Postgres where a stage touches the
database; pure-function stages get pure unit tests. Final: full suite, then
`node scripts/replay.js` under both walk-away rules, numbers reported as
measured — including the skip table and anything the harness could not exercise.
