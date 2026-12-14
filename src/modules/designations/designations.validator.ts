import { z } from 'zod';
import { booleanQuery } from '../../utils/pagination';

const code = z
  .string()
  .trim()
  .min(2)
  .max(30)
  .transform((v) => v.toUpperCase().replace(/[\s.-]+/g, '_'))
  .pipe(z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'Code may contain A-Z, 0-9 and _ and must start with a letter'));
const name = z.string().trim().min(2).max(60);
const description = z.string().trim().max(500).nullable();
const sortOrder = z.number().int().min(0).max(10_000);

export const listDesignationsQuery = z.object({
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),
  status: z.enum(['active', 'inactive']).optional(),
  deleted: booleanQuery.optional(),
  /** `order` (default): the list order (sortOrder, name), as dropdowns use it. `newest`: newest first (the admin table). */
  sort: z.enum(['order', 'newest']).default('order'),
});

export const createDesignationSchema = z.strictObject({
  code,
  name,
  description: description.optional(),
  sortOrder: sortOrder.default(0),
  isActive: z.boolean().default(true),
});

/** The code is fixed once created. */
export const updateDesignationSchema = z
  .strictObject({ name: name.optional(), description: description.optional(), sortOrder: sortOrder.optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide name, description or sortOrder' });

export const designationStatusSchema = z.strictObject({ isActive: z.boolean() });

export type ListDesignationsQuery = z.infer<typeof listDesignationsQuery>;
export type CreateDesignationInput = z.infer<typeof createDesignationSchema>;
export type UpdateDesignationInput = z.infer<typeof updateDesignationSchema>;
