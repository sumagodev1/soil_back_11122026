import { z } from 'zod';
import { ACTIVITY_STATUSES, MAX_PHOTOS } from '../schedules/schedules.shared';

/** Farmer App farms, plantations and schedule (Development Plan F5 / F6, Farmer App M5 / M6). */
const day = z.iso.date('Use YYYY-MM-DD');
/** > 0, ≤ 9,999, at most 2 decimals. */
const area = (what: string) =>
  z
    .number(`${what} must be a number`)
    .positive(`${what} must be more than 0`)
    .max(9999, `${what} can be at most 9,999`)
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, `${what}: at most 2 decimals`);
const optionalId = z.uuid().nullable().optional();
const fileKeys = z.array(z.string().trim().min(1).max(300)).refine((k) => new Set(k).size === k.length, 'Each photo may appear only once');

const farmFields = {
  name: z.string().trim().min(2, 'Farm name: 2–40 characters').max(40, 'Farm name: 2–40 characters'),
  /** Defaults to the farmer's registered village. */
  villageId: optionalId,
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  totalArea: area('Total area'),
  /** Master value of type land_unit. */
  areaUnitId: z.uuid('Choose an area unit'),
  /** Master value of type irrigation_source. */
  irrigationSourceId: optionalId,
  /** Master value of type soil_type. */
  soilTypeId: optionalId,
};
const pinTogether = (v: { latitude?: number | null; longitude?: number | null }) => (v.latitude == null) === (v.longitude == null);
const pinIssue = { message: 'Give both latitude and longitude, or neither', path: ['latitude'] };

export const farmSchema = z.strictObject(farmFields).refine(pinTogether, pinIssue);
export const updateFarmSchema = z
  .strictObject({
    name: farmFields.name.optional(),
    villageId: farmFields.villageId,
    latitude: farmFields.latitude,
    longitude: farmFields.longitude,
    totalArea: farmFields.totalArea.optional(),
    areaUnitId: farmFields.areaUnitId.optional(),
    irrigationSourceId: farmFields.irrigationSourceId,
    soilTypeId: farmFields.soilTypeId,
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Change at least one field', path: ['name'] })
  .refine((v) => v.latitude === undefined || v.longitude === undefined || pinTogether(v), pinIssue);
export type FarmInput = z.infer<typeof farmSchema>;
export type UpdateFarmInput = z.infer<typeof updateFarmSchema>;

export const plantationSchema = z
  .strictObject({
    farmId: z.uuid('Choose a farm'),
    cropId: z.uuid('Choose a crop'),
    varietyId: optionalId,
    /** A variety not in the list (not together with varietyId). */
    varietyText: z
      .string()
      .trim()
      .max(60, 'Variety: at most 60 characters')
      .nullable()
      .optional()
      .transform((v) => v || null),
    /** Master value of type season. */
    seasonId: z.uuid('Choose a season'),
    /** IST date; at most 30 days ahead, and not older than the crop schedule's duration (1,095 days without one). */
    plantationDate: day,
    area: area('Plantation area'),
    remarks: z
      .string()
      .trim()
      .max(500, 'Remarks: at most 500 characters')
      .nullable()
      .optional()
      .transform((v) => v || null),
    /** 1–3 PLANTATION_PHOTO uploads of yours. */
    photoFileKeys: fileKeys.min(1, 'Add 1–3 photos').max(MAX_PHOTOS, 'Add 1–3 photos'),
  })
  .refine((v) => !v.varietyId || !v.varietyText, {
    message: 'Choose a variety from the list or type one, not both',
    path: ['varietyText'],
  });
export type PlantationInput = z.infer<typeof plantationSchema>;

export const plantationsQuery = z.object({ status: z.enum(['ACTIVE', 'HARVESTED']).optional() });
export const scheduleQuery = z.object({
  /** Comma list of UPCOMING, DUE_TODAY, COMPLETED, MISSED. */
  status: z
    .string()
    .trim()
    .max(200)
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(ACTIVITY_STATUSES)).min(1))
    .optional(),
  plantationId: z.uuid().optional(),
});
export type ScheduleQuery = z.infer<typeof scheduleQuery>;

export const completeSchema = z.strictObject({
  /** { fieldKey: value } for the activity's form fields (TEXT: text, NUMBER: a number, DROPDOWN: an option value). */
  formData: z.record(z.string(), z.union([z.string().max(500), z.number(), z.null()])).default({}),
  /** ACTIVITY_PROOF_PHOTO uploads of yours: 1–3 when the activity needs a photo, otherwise 0–3. */
  photoFileKeys: fileKeys.max(MAX_PHOTOS, `At most ${MAX_PHOTOS} photos`).default([]),
  note: z
    .string()
    .trim()
    .max(500, 'Note: at most 500 characters')
    .nullable()
    .optional()
    .transform((v) => v || null),
  /**
   * When the farmer tapped Submit on the device (offline queue). It counts (on time, completion time = this) when
   * it is not in the future (5 minutes of clock skew allowed), its IST date is within the activity's due date and
   * window end, and the request arrives at most 7 days (OFFLINE_SYNC_DAYS) after the window end; otherwise the
   * server time decides.
   */
  submittedAtDevice: z.iso.datetime({ offset: true }).optional(),
});
export type CompleteInput = z.infer<typeof completeSchema>;
