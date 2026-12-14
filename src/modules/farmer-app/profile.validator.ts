import { z } from 'zod';
import { todayIst } from '../profiles/profiles.shared';
import { MAX_FILES } from '../farmers/farmers.validator';
import { PREF_BY_KEY } from './profile.prefs';

/** Farmer App API group "profile" (F2.1–F2.7, F2.10–F2.18): request schemas. */

/** Farm pins must be inside the enabled country (India only today). */
export const INDIA_BOUNDS = { minLat: 6.5, maxLat: 37.5, minLng: 68.0, maxLng: 97.5 } as const;
export const FARM_PIN_MESSAGE = 'Please select the farm location on the map.';

const NAME_MESSAGE = 'Name must be 3–60 characters (letters and spaces only).';
const NAME_PATTERN = /^[A-Za-zऀ-ॿ ]+$/;
const FUTURE_DATE = 'The date cannot be in the future';

/** "YYYY-MM-DD" (a real calendar day). */
const day = (message = 'Use YYYY-MM-DD') => z.iso.date(message);
/** Optional text: trimmed; '' becomes null. */
const optText = (max: number, message: string) =>
  z
    .string()
    .trim()
    .max(max, message)
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional();

// ── F2.2 Edit profile ───────────────────────────────────────────────────────
export const farmerProfileUpdateSchema = z
  .strictObject({
    farmerName: z
      .string(NAME_MESSAGE)
      .transform((v) => v.trim().replace(/\s+/g, ' '))
      .refine((v) => v.length >= 3 && v.length <= 60 && NAME_PATTERN.test(v), NAME_MESSAGE),
    dateOfBirth: day().refine((v) => v <= todayIst(), 'Date of birth cannot be in the future.'),
    isWhatsappNumber: z.boolean().optional(),
    countryId: z.string('Choose a country from the list.').refine((v) => v === 'IN', 'Choose a country from the list.'),
    stateId: z.uuid('Choose a State from the list.'),
    districtId: z.uuid('Choose a District from the list.'),
    talukaId: z.uuid('Choose a Taluka from the list.'),
    villageId: z.uuid('Choose a Village from the list.').nullable().optional(),
    otherVillageName: z
      .string()
      .trim()
      .min(2, 'Village name: 2–60 characters.')
      .max(60, 'Village name: 2–60 characters.')
      .nullable()
      .optional(),
    addressLandmark: optText(200, 'Address / landmark: up to 200 characters.'),
    officerId: z.uuid('Please select an Officer for your District.').nullable().optional(),
    distributorId: z.uuid('Please select a Distributor for your Taluka.').nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (!v.villageId === !v.otherVillageName)
      ctx.addIssue({ code: 'custom', path: ['villageId'], message: 'Choose your village or type its name.' });
  });

// ── F2.3 – F2.7 ─────────────────────────────────────────────────────────────
export const photoSchema = z.strictObject({
  photoFileKey: z.string('Choose a photo.').trim().min(1, 'Choose a photo.').max(300, 'Choose a photo.'),
});

export const farmLocationSchema = z
  .strictObject({
    latitude: z.number(FARM_PIN_MESSAGE),
    longitude: z.number(FARM_PIN_MESSAGE),
    address: optText(300, 'Address: up to 300 characters.'),
  })
  .superRefine((v, ctx) => {
    const b = INDIA_BOUNDS;
    if (v.latitude < b.minLat || v.latitude > b.maxLat || v.longitude < b.minLng || v.longitude > b.maxLng)
      ctx.addIssue({ code: 'custom', path: ['latitude'], message: FARM_PIN_MESSAGE });
  });

export const changeOfficerSchema = z.strictObject({ officerId: z.uuid('Please select an Officer for your District.') });
export const changeDistributorSchema = z.strictObject({ distributorId: z.uuid('Please select a Distributor for your Taluka.') });
export const languageSchema = z.strictObject({ language: z.enum(['mr', 'hi', 'en'], 'Choose Marathi, Hindi or English.') });

// ── F2.10 Notification preferences ──────────────────────────────────────────
export const notificationPrefsSchema = z.strictObject({
  preferences: z
    .array(z.strictObject({ key: z.string().trim().min(1).max(40), enabled: z.boolean() }))
    .min(1, 'Send 1 to 10 preferences.')
    .max(10, 'Send 1 to 10 preferences.')
    .superRefine((items, ctx) => {
      if (new Set(items.map((p) => p.key)).size !== items.length)
        ctx.addIssue({ code: 'custom', message: 'Each preference may appear only once.' });
      items.forEach((p, i) => {
        const def = PREF_BY_KEY.get(p.key);
        if (!def) ctx.addIssue({ code: 'custom', path: [i, 'key'], message: 'Unknown notification preference.' });
        else if (def.locked) ctx.addIssue({ code: 'custom', path: [i, 'key'], message: 'This notification cannot be turned off.' });
      });
    }),
});

// ── Lists ───────────────────────────────────────────────────────────────────
export const myVideosQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const docsListQuery = myVideosQuery;

// ── F2.12 / F2.14 / F2.17 My documents ─────────────────────────────────────
const fileKeys = (max: number) =>
  z
    .array(z.string().trim().min(1).max(300))
    .min(1, 'Add at least one file')
    .max(max, `Up to ${max} files per upload`)
    .refine((keys) => new Set(keys).size === keys.length, 'Each file may appear only once');
const pastDay = day()
  .refine((v) => v <= todayIst(), FUTURE_DATE)
  .nullable()
  .optional();
const links = {
  farmId: z.uuid('Choose one of your farms.').nullable().optional(),
  plantationId: z.uuid('Choose one of your plantations.').nullable().optional(),
};

export const soilReportSchema = z.strictObject({
  fileKeys: fileKeys(MAX_FILES.SOIL_REPORT),
  reportDate: pastDay,
  labName: optText(100, 'Lab name: up to 100 characters.'),
  ...links,
});
export const productBillSchema = z.strictObject({
  fileKeys: fileKeys(MAX_FILES.PRODUCT_BILL),
  productIds: z
    .array(z.uuid('Choose products from the list.'))
    .max(20, 'Up to 20 products.')
    .refine((ids) => new Set(ids).size === ids.length, 'Each product may appear only once.')
    .default([]),
  purchaseDate: pastDay,
});
export const farmPhotosSchema = z.strictObject({ fileKeys: fileKeys(MAX_FILES.FARM_PHOTO), ...links });

export type FarmerProfileUpdateInput = z.infer<typeof farmerProfileUpdateSchema>;
export type PhotoInput = z.infer<typeof photoSchema>;
export type FarmLocationInput = z.infer<typeof farmLocationSchema>;
export type ChangeOfficerInput = z.infer<typeof changeOfficerSchema>;
export type ChangeDistributorInput = z.infer<typeof changeDistributorSchema>;
export type LanguageInput = z.infer<typeof languageSchema>;
export type NotificationPrefsInput = z.infer<typeof notificationPrefsSchema>;
export type PageQuery = z.infer<typeof myVideosQuery>;
export type SoilReportInput = z.infer<typeof soilReportSchema>;
export type ProductBillInput = z.infer<typeof productBillSchema>;
export type FarmPhotosInput = z.infer<typeof farmPhotosSchema>;
