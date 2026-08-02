// apps/api/schemas/org.js
import { z } from 'zod';
import { emailSchema, passwordSchema } from './common.js';

// Invites are deliberately restricted to admin/member — a second owner is
// a transfer-of-control action, not something a link in an email should
// grant. Promoting an existing member to owner is a separate, explicit
// PATCH by an existing owner (see membership role update below), not
// something an invite can do directly.
export const inviteCreateSchema = z.object({
  email: emailSchema,
  role: z.enum(['admin', 'member']).default('member'),
});

export const membershipRoleUpdateSchema = z.object({
  role: z.enum(['owner', 'admin', 'member']),
});

export const acceptInviteSchema = z.object({
  password: passwordSchema.optional(),
});
