// apps/api/services/policy/persist.js
//
// Writing a decision down. Kept out of index.js on purpose: decide() is a
// pure function of a snapshot, and the moment it takes a transaction
// handle it stops being trivially testable and starts being something
// that could, in principle, read something else from the database
// mid-decision. The split is what keeps "policy is deterministic" a
// property of the code rather than a claim in a comment.
//
// db/schema.js on policy_decisions.stateSnapshot: it "must be complete
// enough to re-run the policy deterministically against it; that
// completeness is what makes 'replay the 20 historical negotiations
// through each version' a real capability rather than an aspiration."
// The snapshot is therefore stored verbatim, not summarised — and
// test/policy-persistence.test.js re-runs decide() against the value read
// back out of jsonb and requires an identical decision, which is the only
// form of that claim that is actually checked rather than asserted.

import { policyDecisions } from '../../db/schema.js';

/**
 * @param tx        org-scoped transaction
 * @param decision  the return value of decide() — either variant
 * @param state     the snapshot decide() was called with, stored verbatim
 * @returns the inserted row's id
 */
export async function persistDecision(tx, {
  orgId,
  negotiationId,
  roundNumber,
  decision,
  state,
  triggerMessageId = null,
  extractionId = null,
  renderedMessageId = null,
  chosenDelaySeconds = null,
}) {
  const [row] = await tx.insert(policyDecisions).values({
    orgId,
    negotiationId,
    roundNumber,

    triggerMessageId,
    extractionId,
    renderedMessageId,

    policyVersion: decision.policyVersion,
    utilityFnVersion: decision.utilityFnVersion,

    // The review variant persists as move = 'needs_human_review'. It is
    // not a move and nothing renders it, but it is the record that the
    // engine was asked and could not answer — which is exactly the case
    // a buyer needs to be able to find later.
    move: decision.move,
    stateSnapshot: state,
    sanctionedValues: decision.sanctionedValues ?? null,

    rationaleCode: decision.rationaleCode,
    // Written by policy code. db/schema.js: "a decision record whose
    // reasoning came from the model it is supposedly constraining would
    // defeat the entire architecture."
    rationale: decision.rationale,

    ourPackageUtilityBp: decision.ourPackageUtilityBp ?? null,
    supplierPackageUtilityBp: decision.supplierPackageUtilityBp ?? null,
    acceptanceThresholdBp: decision.acceptanceThresholdBp ?? null,

    floorCheckPassed: decision.floorCheckPassed ?? true,
    floorCheckDetail: decision.floorCheckDetail ?? null,

    chosenDelaySeconds,
  }).returning({ id: policyDecisions.id });

  return row.id;
}
