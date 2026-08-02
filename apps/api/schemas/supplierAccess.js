// apps/api/schemas/supplierAccess.js
import { z } from 'zod';
import { opaqueTokenSchema } from './common.js';

export const accessTokenParamsSchema = z.object({ token: opaqueTokenSchema });

export const codeSubmitSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits.'),
});
