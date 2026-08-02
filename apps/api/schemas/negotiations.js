// apps/api/schemas/negotiations.js
import { z } from 'zod';
import { emailSchema, companyNameSchema } from './common.js';

// Fields a buyer supplies at creation only — they describe the supplier
// contact and the negotiation's identity, not something replaced by a
// PUT later. Editing the supplier email is "create a new negotiation",
// not "update this one".
export const negotiationCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  itemName: z.string().trim().min(1).max(200),
  itemDescription: z.string().trim().max(2000).optional(),
  supplierEmail: emailSchema,
  supplierCompanyName: companyNameSchema.optional(),
  supplierRepresentativeName: z.string().trim().max(200).optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  deadlineAt: z.coerce.date().optional(),
  plannedRounds: z.number().int().positive().max(1000).optional(),
  policyProfile: z.string().trim().max(100).optional(),
});

// The editable field set — deliberately excludes every engine-owned
// column (status, roundNumber, pendingMessageId, openedAt, concludedAt,
// utilityAtAllFloorsBp, ...) and every creation-only field (supplier
// identity). PUT requires all of these; PATCH makes them optional.
const editableFields = {
  name: z.string().trim().min(1).max(200),
  itemName: z.string().trim().min(1).max(200),
  itemDescription: z.string().trim().max(2000).nullable(),
  supplierRepresentativeName: z.string().trim().max(200).nullable(),
  deadlineAt: z.coerce.date(),
  plannedRounds: z.number().int().positive().max(1000),
  policyProfile: z.string().trim().max(100),
};

export const negotiationReplaceSchema = z.object(editableFields);
export const negotiationPatchSchema = z.object(editableFields).partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required.' });

export const negotiationListQuerySchema = z.object({
  status: z.enum(['draft', 'awaiting_supplier', 'active', 'escalated', 'closed']).optional(),
  limit: z.coerce.number().int().positive().max(100).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});

export const negotiationCloseSchema = z.object({
  outcomeReason: z.enum(['concluded', 'walked_away', 'expired', 'abandoned']),
});

export const negotiationIdParamsSchema = z.object({ id: z.uuid() });
