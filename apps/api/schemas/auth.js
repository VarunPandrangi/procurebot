// apps/api/schemas/auth.js
import { z } from 'zod';
import { emailSchema, passwordSchema, companyNameSchema, opaqueTokenSchema } from './common.js';

export const signupSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  companyName: companyNameSchema,
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(256),
});

export const magicRequestSchema = z.object({
  email: emailSchema,
});

export const magicConsumeSchema = z.object({
  token: opaqueTokenSchema,
  companyName: companyNameSchema.optional(),
});

export const verifyConfirmSchema = z.object({
  token: opaqueTokenSchema,
});
