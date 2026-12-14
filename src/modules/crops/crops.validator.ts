import { z } from 'zod';

/** Crop, Crop Variety and Crop Stage masters (Admin Panel §3). */
const name = z.string().trim().min(2, 'Name: 2–60 characters').max(60);
const local = z
  .string()
  .trim()
  .max(60)
  .optional()
  .transform((v) => v || undefined);
export const translations = z.strictObject({ mr: local, hi: local });
const sortOrder = z.number().int().min(0).max(10000);

export const cropSchema = z.strictObject({
  name,
  translations: translations.prefault({}),
  imageKey: z.string().trim().min(5).max(200).nullable().optional(),
  isPerennial: z.boolean().default(false),
  sortOrder: sortOrder.optional(),
});
export const updateCropSchema = z.strictObject({
  name: name.optional(),
  translations: translations.optional(),
  imageKey: z.string().trim().min(5).max(200).nullable().optional(),
  isPerennial: z.boolean().optional(),
  sortOrder: sortOrder.optional(),
});
export const statusSchema = z.strictObject({ isActive: z.boolean() });
export const listCropsQuery = z.object({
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

export const varietySchema = z.strictObject({ name, translations: translations.prefault({}), sortOrder: sortOrder.optional() });
export const updateVarietySchema = z.strictObject({
  name: name.optional(),
  translations: translations.optional(),
  sortOrder: sortOrder.optional(),
});

const day = z.number().int('Whole days').min(0, 'Day 0 or later').max(3650);
const stageRange = (v: { startDay?: number; endDay?: number }) =>
  v.startDay === undefined || v.endDay === undefined || v.endDay >= v.startDay;
const RANGE_MSG = { message: 'End day must be on or after the start day', path: ['endDay'] };
export const stageSchema = z
  .strictObject({ name, translations: translations.prefault({}), startDay: day, endDay: day })
  .refine(stageRange, RANGE_MSG);
export const updateStageSchema = z
  .strictObject({ name: name.optional(), translations: translations.optional(), startDay: day.optional(), endDay: day.optional() })
  .refine(stageRange, RANGE_MSG);

export const childParams = z.object({ id: z.uuid(), childId: z.uuid() });

export type CropInput = z.infer<typeof cropSchema>;
export type UpdateCropInput = z.infer<typeof updateCropSchema>;
export type VarietyInput = z.infer<typeof varietySchema>;
export type StageInput = z.infer<typeof stageSchema>;
export type ListCropsQuery = z.infer<typeof listCropsQuery>;
