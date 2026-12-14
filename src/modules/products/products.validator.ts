import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';

/** Products, pack sizes and prices (Admin Panel §7.6). */
export const PACK_UNITS = ['ML', 'LITRE', 'GRAM', 'KG'] as const;

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v ? v : v === undefined ? undefined : null));
/** ₹, more than 0, at most 2 decimals. */
export const money = z
  .number('Enter an amount')
  .positive('Must be more than 0')
  .max(9_999_999.99)
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'At most 2 decimals');
const date = z.iso.date('Use YYYY-MM-DD');
const langText = z
  .strictObject({
    name: z.string().trim().max(100).optional(),
    description: z.string().trim().max(5000).optional(),
    benefits: z.string().trim().max(5000).optional(),
    usage: z.string().trim().max(5000).optional(),
    precautions: z.string().trim().max(5000).optional(),
  })
  .optional();

const productFields = {
  name: z.string().trim().min(2, 'Product name: 2–100 characters').max(100),
  categoryId: z.uuid('Choose a category'),
  description: text(5000),
  benefits: text(5000),
  usage: text(5000),
  precautions: text(5000),
  usageVerified: z.boolean().optional(),
  translations: z.strictObject({ mr: langText, hi: langText }).optional(),
  imageKey: z.string().trim().min(5).max(200).nullable().optional(),
  leafletKey: z.string().trim().min(5).max(200).nullable().optional(),
  forOrdering: z.boolean().optional(),
  forFarmerSale: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
};
const availableFor = (v: { forOrdering?: boolean; forFarmerSale?: boolean }) => v.forOrdering !== false || v.forFarmerSale !== false;
const AVAILABLE_MSG = { message: 'Available For: choose Ordering, Farmer Sale or both', path: ['forOrdering'] };

export const packSchema = z.strictObject({
  sizeValue: z
    .number('Enter the size')
    .positive('Size must be more than 0')
    .max(9_999_999)
    .refine((v) => Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-6, 'At most 3 decimals'),
  unit: z.enum(PACK_UNITS),
});

export const createProductSchema = z
  .strictObject({ ...productFields, packs: z.array(packSchema).min(1, 'Add at least one pack size').max(20) })
  .refine(availableFor, AVAILABLE_MSG);
export const updateProductSchema = z
  .strictObject({
    ...Object.fromEntries(Object.entries(productFields).map(([k, v]) => [k, (v as z.ZodType).optional()])),
  } as { [K in keyof typeof productFields]: z.ZodOptional<(typeof productFields)[K]> })
  .refine(availableFor, AVAILABLE_MSG);
export const productStatusSchema = z.strictObject({ isActive: z.boolean() });
export const packStatusSchema = z.strictObject({ isActive: z.boolean() });

/** Default: newest product first (createdAt desc). */
export const listProductsQuery = listQuerySchema(['createdAt', 'name', 'code', 'sortOrder'], 'createdAt', {
  categoryId: z.uuid().optional(),
  status: z.enum(['active', 'inactive']).optional(),
  pricing: z.enum(['complete', 'incomplete']).optional(),
});

export const setPricesSchema = z.strictObject({
  effectiveFrom: date,
  basePrice: money,
  farmerPrice: money,
  rolePrices: z
    .array(z.strictObject({ tierId: z.uuid(), price: money }))
    .min(1)
    .max(50),
  /** 10–250 characters; required when the pack already has prices. */
  reason: z.string().trim().min(10, 'Reason: 10–250 characters').max(250).optional(),
});
export const packParams = z.object({ id: z.uuid(), packId: z.uuid() });
export const bulkCommitQuery = z.object({
  effectiveFrom: date,
  reason: z.string().trim().min(10, 'Reason: 10–250 characters').max(250),
});

export type CreateProductInput = z.infer<typeof createProductSchema>;
export type UpdateProductInput = z.infer<typeof updateProductSchema>;
export type ListProductsQuery = z.infer<typeof listProductsQuery>;
export type PackInput = z.infer<typeof packSchema>;
export type SetPricesInput = z.infer<typeof setPricesSchema>;
