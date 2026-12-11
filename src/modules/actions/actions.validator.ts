import { z } from 'zod';
import { booleanQuery } from '../../utils/pagination';

/** ?deleted=true lists deleted actions (requires permissions:delete). */
export const listActionsQuery = z.object({ deleted: booleanQuery.optional() });

const code = z
  .string()
  .trim()
  .min(2)
  .max(50)
  .transform((v) => v.toLowerCase())
  .pipe(z.string().regex(/^[a-z][a-z0-9_]*$/, 'Code may contain a-z, 0-9 and _ and must start with a letter'));

export const createActionSchema = z.strictObject({
  code,
  name: z.string().trim().min(2).max(50),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
});

export const updateActionSchema = z
  .strictObject({
    name: z.string().trim().min(2).max(50).optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .refine((v) => v.name !== undefined || v.sortOrder !== undefined, { message: 'Provide name or sortOrder' });

export type CreateActionInput = z.infer<typeof createActionSchema>;
export type UpdateActionInput = z.infer<typeof updateActionSchema>;
