import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';
import { exportFormat, fromBeforeTo, istDayField, rangeIssue } from '../field-work/field.shared';

/** Crop Results (step 19): Farmer App F12.1–F12.3 / F12.7 and Admin Panel §6.7 (frontend/src/api/monitoring.api.ts). */
export const MAX_PHOTOS = 5;
export const MAX_PRODUCTS = 20;
export const CROP_MESSAGE = 'Choose a plantation or enter the crop name.';
export const OWN_PLANTATION_MESSAGE = 'Choose one of your plantations.';
export const OTHER_CROP_MESSAGE = 'Enter a crop name of 2 to 60 characters.';
export const PHOTOS_MESSAGE = 'Add 1 to 5 photos.';
export const PRODUCTS_MESSAGE = 'Choose products from the SCT catalogue.';
const unique = (v: string[]) => new Set(v).size === v.length;

// ── Farmer App ──────────────────────────────────────────────────────────────
export const myCropResultsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type MyCropResultsQuery = z.infer<typeof myCropResultsQuery>;

/** F12.2: exactly one of plantationId / otherCropName; 1–5 CROP_RESULT_PHOTO keys; ≤ 20 active products. */
export const submitCropResultSchema = z
  .strictObject({
    plantationId: z.uuid(OWN_PLANTATION_MESSAGE).nullable().optional(),
    otherCropName: z
      .string(OTHER_CROP_MESSAGE)
      .trim()
      .nullable()
      .optional()
      .transform((v) => v || null),
    photoFileKeys: z
      .array(z.string(PHOTOS_MESSAGE).trim().min(1, PHOTOS_MESSAGE).max(200, PHOTOS_MESSAGE), PHOTOS_MESSAGE)
      .min(1, PHOTOS_MESSAGE)
      .max(MAX_PHOTOS, PHOTOS_MESSAGE)
      .refine(unique, PHOTOS_MESSAGE),
    productIds: z
      .array(z.uuid(PRODUCTS_MESSAGE), PRODUCTS_MESSAGE)
      .max(MAX_PRODUCTS, PRODUCTS_MESSAGE)
      .refine(unique, PRODUCTS_MESSAGE)
      .optional()
      .transform((v) => v ?? []),
    description: z
      .string('Description must be text')
      .trim()
      .max(500, 'Description: at most 500 characters')
      .nullable()
      .optional()
      .transform((v) => v || null),
  })
  .superRefine((v, ctx) => {
    const plantation = !!v.plantationId;
    const other = !!v.otherCropName;
    if (plantation === other) ctx.addIssue({ code: 'custom', message: CROP_MESSAGE, path: ['plantationId'] });
    else if (other && (v.otherCropName!.length < 2 || v.otherCropName!.length > 60))
      ctx.addIssue({ code: 'custom', message: OTHER_CROP_MESSAGE, path: ['otherCropName'] });
  });
export type SubmitCropResultInput = z.infer<typeof submitCropResultSchema>;

// ── Admin Panel ─────────────────────────────────────────────────────────────
const filters = {
  cropId: z.union([z.literal('OTHER'), z.uuid('Invalid crop id')]).optional(),
  locationId: z.uuid('Invalid id').optional(),
  officerId: z.union([z.literal('none'), z.uuid('Invalid officer id')]).optional(),
  distributorId: z.union([z.literal('none'), z.uuid('Invalid distributor id')]).optional(),
  productId: z.uuid('Invalid product id').optional(),
  deleted: z.enum(['exclude', 'only'], 'Use deleted=exclude or only').optional(),
  from: istDayField.optional(),
  to: istDayField.optional(),
};
const sorts = ['submittedAt'] as const;
export const cropResultsQuery = listQuerySchema(sorts, 'submittedAt', filters).refine(fromBeforeTo, rangeIssue);
export type CropResultsQuery = z.infer<typeof cropResultsQuery>;
export const cropResultsExportQuery = listQuerySchema(sorts, 'submittedAt', { ...filters, format: exportFormat }).refine(
  fromBeforeTo,
  rangeIssue,
);
export type CropResultsExportQuery = z.infer<typeof cropResultsExportQuery>;
