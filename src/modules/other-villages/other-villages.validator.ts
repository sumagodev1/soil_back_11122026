import { z } from 'zod';

const villageName = z.string().trim().min(2, 'Name must be 2–100 characters').max(100);

export const listOtherVillagesQuery = z.object({
  status: z.enum(['PENDING', 'MAPPED', 'ADDED', 'REJECTED']).default('PENDING'),
  talukaId: z.uuid().optional(),
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),
});

export const createOtherVillageSchema = z.strictObject({
  talukaId: z.uuid(),
  name: villageName,
  farmerId: z.uuid().nullable().optional(),
  note: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((v) => v || undefined),
});

export const mapOtherVillageSchema = z.strictObject({ villageId: z.uuid() });

export const addOtherVillageSchema = z
  .strictObject({
    /** Defaults to the name as typed. */
    name: villageName.optional(),
    code: z
      .string()
      .trim()
      .max(20)
      .regex(/^\d*$/, 'LGD code may contain digits only')
      .transform((v) => v || null)
      .nullable()
      .optional(),
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
  })
  .refine((v) => ((v.latitude ?? null) === null) === ((v.longitude ?? null) === null), {
    message: 'Give both latitude and longitude, or neither',
    path: ['latitude'],
  });

export const rejectOtherVillageSchema = z.strictObject({ reason: z.string().trim().min(3, 'Give a reason').max(500) });

export type ListOtherVillagesQuery = z.infer<typeof listOtherVillagesQuery>;
export type CreateOtherVillageInput = z.infer<typeof createOtherVillageSchema>;
export type AddOtherVillageInput = z.infer<typeof addOtherVillageSchema>;
