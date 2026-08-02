// apps/api/schemas/messages.js
import { z } from 'zod';

export const messageCreateSchema = z.object({
  content: z.string().trim().min(1).max(10000),
});

export const messageUpdateSchema = z.object({
  content: z.string().trim().min(1).max(10000),
});

export const messageIdParamsSchema = z.object({ id: z.uuid(), messageId: z.uuid() });

export const messageListQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(200).default(100),
  offset: z.coerce.number().int().nonnegative().default(0),
});
