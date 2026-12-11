import { z } from 'zod';
import { booleanQuery } from '../../utils/pagination';

/** Levels a tier's areas can be at (a whole State is not a Distributor area). */
export const TIER_AREA_LEVELS = ['DIVISION', 'DISTRICT', 'TALUKA', 'VILLAGE'] as const;
export const SENIOR_VISIT_RULES = ['NONE', 'RAISE', 'RECEIVE', 'BOTH'] as const;

const code = z
  .string()
  .trim()
  .min(2)
  .max(30)
  .transform((v) => v.toUpperCase().replace(/[\s.-]+/g, '_'))
  .pipe(z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'Code may contain A-Z, 0-9 and _ and must start with a letter'));

const fields = {
  parentId: z.uuid('Invalid parent tier id').nullable(),
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(500).nullable(),
  areaLevel: z.enum(TIER_AREA_LEVELS),
  sortOrder: z.number().int().min(0).max(10_000),
  canAddSubordinates: z.boolean(),
  canAddFarmers: z.boolean(),
  canSellToFarmers: z.boolean(),
  canOrderFromMainCompany: z.boolean(),
  canOrderFromAnyAncestor: z.boolean(),
  seniorVisit: z.enum(SENIOR_VISIT_RULES),
  marginPercent: z.number().min(0).max(100).multipleOf(0.01).nullable(),
};

export const listTiersQuery = z.object({
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),
  status: z.enum(['active', 'inactive']).optional(),
  deleted: booleanQuery.optional(),
});

export const createTierSchema = z.strictObject({
  code,
  name: fields.name,
  parentId: fields.parentId.default(null),
  description: fields.description.optional(),
  areaLevel: fields.areaLevel,
  sortOrder: fields.sortOrder.default(0),
  canAddSubordinates: fields.canAddSubordinates.default(false),
  canAddFarmers: fields.canAddFarmers.default(false),
  canSellToFarmers: fields.canSellToFarmers.default(false),
  canOrderFromMainCompany: fields.canOrderFromMainCompany.default(true),
  canOrderFromAnyAncestor: fields.canOrderFromAnyAncestor.default(true),
  seniorVisit: fields.seniorVisit.default('NONE'),
  marginPercent: fields.marginPercent.optional(),
  isActive: z.boolean().default(true),
});

/** Everything except the code, which is fixed once created. */
export const updateTierSchema = z
  .strictObject(
    Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])) as {
      [K in keyof typeof fields]: z.ZodOptional<(typeof fields)[K]>;
    },
  )
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to change' });

export const tierStatusSchema = z.strictObject({ isActive: z.boolean() });

export type ListTiersQuery = z.infer<typeof listTiersQuery>;
export type CreateTierInput = z.infer<typeof createTierSchema>;
export type UpdateTierInput = z.infer<typeof updateTierSchema>;
