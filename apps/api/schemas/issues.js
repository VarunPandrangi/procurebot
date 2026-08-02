// apps/api/schemas/issues.js
//
// negotiation_issues is versioned and immutable once superseded
// (db/schema.js, drizzle/0001's prevent_issue_mutation trigger). Every
// PUT/PATCH here creates a NEW version rather than modifying a row in
// place — see services/issues.js for the retire-then-insert ordering the
// partial unique index requires.

import { z } from 'zod';

const moneyFields = {
  issueKey: z.string().trim().min(1).max(100),
  valueKind: z.enum(['money', 'quantity', 'duration_days', 'count', 'text']),
  direction: z.enum(['lower_is_better', 'higher_is_better']),
  unitCode: z.string().trim().max(50).nullable().optional(),
  currency: z.string().trim().length(3).toUpperCase().nullable().optional(),
  valueScale: z.number().int().min(0).max(8).default(0),
  quotedValue: z.number().int().nullable().optional(),
  targetValue: z.number().int(),
  walkAwayValue: z.number().int(),
  weightBp: z.number().int().min(0).max(10000),
  concessionBudget: z.number().int().min(0),
  notes: z.string().trim().max(2000).nullable().optional(),
};

export const issueCreateSchema = z.object(moneyFields).refine(
  (v) => v.valueKind !== 'money' || !!v.currency,
  { message: 'currency is required when valueKind is money.', path: ['currency'] },
);

// Same shape for a PUT (a version is a full re-declaration), and a
// partial version for PATCH — the service merges a PATCH onto the
// current version's values before re-validating the cross-field
// invariants (target-vs-walkaway direction, concession-used-within-new-
// budget) that only make sense against the merged result.
export const issueReplaceSchema = issueCreateSchema;
export const issuePatchSchema = z.object(moneyFields).partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required.' });

export const issueIdParamsSchema = z.object({ id: z.uuid(), issueId: z.uuid() });
