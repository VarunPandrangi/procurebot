// apps/api/schemas/common.js
//
// Shared Zod primitives. `emailSchema` exists because four tables —
// users, magic_link_tokens, org_invites, supplier_contacts — each carry
// a `CHECK (email = lower(email))` constraint (db/schema.js). Any insert
// that forgets to normalize case throws a raw constraint violation at
// the database, which is a 500 unless every call site remembers to
// lowercase first. One schema, always used at the boundary, makes that
// impossible to forget.

import { z } from 'zod';

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email());

// Length floor only — this app doesn't second-guess a user's password
// strength beyond "long enough that argon2 is doing real work", per no
// stated requirement for a composition policy in the task.
export const passwordSchema = z.string().min(8).max(256);

export const companyNameSchema = z.string().trim().min(1).max(200);

// Opaque bearer tokens (magic link, verification, invite, supplier
// access) arrive as URL-safe base64. Format-checked, not decoded — the
// database lookup by hash is what actually validates them.
export const opaqueTokenSchema = z.string().trim().min(16).max(512);
