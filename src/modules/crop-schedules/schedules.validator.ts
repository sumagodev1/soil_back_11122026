import { z } from 'zod';

/** Crop-wise Schedule Master (Admin Panel §7.5). English is required; Marathi and Hindi fall back to English. */
const langs = (min: number, max: number, what: string) => {
  const one = z.string().trim().min(min, `${what}: ${min}–${max} characters`).max(max, `${what}: ${min}–${max} characters`);
  const opt = z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined)
    .refine((v) => v === undefined || v.length >= min, `${what}: ${min}–${max} characters`);
  return z.strictObject({ en: one, mr: opt, hi: opt });
};
const label = z.strictObject({
  en: z.string().trim().min(1, 'Label required').max(60),
  mr: z.string().trim().max(60).optional(),
  hi: z.string().trim().max(60).optional(),
});

export const formFieldSchema = z
  .strictObject({
    label,
    type: z.enum(['TEXT', 'NUMBER', 'DROPDOWN']),
    required: z.boolean().default(false),
    options: z
      .array(z.strictObject({ value: z.string().trim().min(1).max(60), label: z.string().trim().min(1).max(60) }))
      .max(20)
      .optional(),
  })
  .refine((f) => f.type !== 'DROPDOWN' || (f.options?.length ?? 0) >= 2, {
    message: 'A dropdown needs at least 2 options',
    path: ['options'],
  });

export const activitySchema = z.strictObject({
  title: langs(3, 120, 'Title'),
  instructions: langs(10, 2000, 'Instructions'),
  dayOffset: z.number().int('Whole days').min(0, 'Day 0–1,095').max(1095, 'Day 0–1,095'),
  completionWindow: z.number().int().min(0).max(365).default(0),
  formFields: z.array(formFieldSchema).max(10).default([]),
  photoRequired: z.boolean().default(false),
  attachmentKey: z.string().trim().min(5).max(200).nullable().optional(),
  productIds: z.array(z.uuid()).max(20).default([]),
});
export const updateActivitySchema = activitySchema.partial();

export const createScheduleSchema = z.strictObject({ cropId: z.uuid(), notes: z.string().trim().max(500).optional() });
export const publishSchema = z.strictObject({
  /** Required when an older version is published: whether plantations on it move to the new version. */
  applyToExisting: z.boolean().optional(),
});
export const activityParams = z.object({ id: z.uuid(), activityId: z.uuid() });

export type ActivityInput = z.infer<typeof activitySchema>;
