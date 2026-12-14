import { z } from 'zod';
import { MASTER_TYPE_CODES } from './masters.catalog';

const name = z.string().trim().min(2, 'Name must be 2–50 characters').max(50, 'Name must be 2–50 characters');
const translation = z
  .string()
  .trim()
  .max(100)
  .transform((v) => v || undefined)
  .optional();
const translations = z
  .strictObject({ mr: translation, hi: translation })
  .transform((t) => Object.fromEntries(Object.entries(t).filter(([, v]) => v)));

export const masterTypeParam = z.object({ type: z.enum(MASTER_TYPE_CODES, 'Unknown master list') });
export const masterValueParams = masterTypeParam.extend({ id: z.uuid('Invalid id') });

export const listMasterValuesQuery = z.object({
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),
  status: z.enum(['active', 'inactive']).optional(),
  /** `order` (default): the list order (sortOrder, name), as dropdowns use it. `newest`: newest first (the admin table). */
  sort: z.enum(['order', 'newest']).default('order'),
});

export const createMasterValueSchema = z.strictObject({
  name,
  translations: translations.default({}),
  sortOrder: z.number().int().min(0).max(10000).optional(),
});
export const updateMasterValueSchema = z.strictObject({
  name: name.optional(),
  translations: translations.optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
});
export const masterValueStatusSchema = z.strictObject({ isActive: z.boolean() });

export type ListMasterValuesQuery = z.infer<typeof listMasterValuesQuery>;
export type CreateMasterValueInput = z.infer<typeof createMasterValueSchema>;
export type UpdateMasterValueInput = z.infer<typeof updateMasterValueSchema>;
