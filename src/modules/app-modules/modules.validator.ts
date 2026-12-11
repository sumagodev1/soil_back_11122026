import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';

const code = z
  .string()
  .trim()
  .min(2)
  .max(50)
  .transform((v) => v.toLowerCase())
  .pipe(z.string().regex(/^[a-z][a-z0-9_]*$/, 'Code may contain a-z, 0-9 and _ and must start with a letter'));

const actionCodes = z
  .array(z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_]*$/))
  .max(50)
  .transform((a) => [...new Set(a)]);

export const listModulesQuery = listQuerySchema(['sortOrder', 'name', 'code', 'createdAt'] as const, 'sortOrder', {
  status: z.enum(['active', 'inactive']).optional(),
  parentId: z.uuid().optional(),
  deleted: booleanQuery.optional(),
});

export const createModuleSchema = z.strictObject({
  code,
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).nullable().optional(),
  parentId: z.uuid().nullable().optional(),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
  isActive: z.boolean().default(true),
  /** Action codes to generate permissions for, e.g. ["view","list","create"]. */
  actions: actionCodes.default([]),
});

export const updateModuleSchema = z
  .strictObject({
    name: z.string().trim().min(2).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    parentId: z.uuid().nullable().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field' });

export const moduleStatusSchema = z.strictObject({ isActive: z.boolean() });

export type ListModulesQuery = z.infer<typeof listModulesQuery>;
export type CreateModuleInput = z.infer<typeof createModuleSchema>;
export type UpdateModuleInput = z.infer<typeof updateModuleSchema>;
