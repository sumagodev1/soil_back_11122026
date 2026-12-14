import { z } from 'zod';
import { LANG_CODES } from './common-app.catalog';

export { fileUrlQuery, presignSchema, type PresignInput } from '../files/files.validator';

/** Common APIs (C1–C21) request schemas. */
const lang = z.enum(LANG_CODES).optional();
const page = z.coerce.number().int().min(1).default(1);
const limit = z.coerce.number().int().min(1).max(100).default(20);
const search = z
  .string()
  .trim()
  .max(60)
  .optional()
  .transform((v) => v || undefined);
const flag = z.enum(['true', 'false']).optional();
const appName = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(['farmer', 'distributor', 'officer'], 'app must be farmer, distributor or officer'))
  .optional();

export const langQuery = z.object({ lang });

export const appConfigQuery = z.object({
  app: z.string().trim().max(20).optional(),
  platform: z.enum(['android', 'ios']).optional(),
  version: z.string().trim().max(20).optional(),
  lang,
});

export const statesQuery = z.object({
  countryId: z
    .string({ error: 'Country is required' })
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, 'Country is required'),
  lang,
});
export const divisionsQuery = z.object({ stateId: z.uuid('State is required'), lang });
export const districtsQuery = z
  .object({ stateId: z.uuid('Invalid state').optional(), divisionId: z.uuid('Invalid division').optional(), lang })
  .refine((q) => q.stateId || q.divisionId, { message: 'State or division is required', path: ['stateId'] });
export const talukasQuery = z.object({ districtId: z.uuid('District is required'), lang });
export const villagesQuery = z.object({ talukaId: z.uuid('Taluka is required'), search, page, limit, lang });
export const villageParam = z.object({ villageId: z.uuid('Invalid village id') });

export const cropsQuery = z.object({ search, lang });
export const varietiesQuery = z.object({ cropId: z.uuid('Crop is required'), lang });

export const masterTypeParam = z.object({ type: z.string().regex(/^[a-z][a-z-]{1,39}$/, 'Invalid master list') });
export const mastersQuery = z.object({ app: appName, lang });

export const geocodeQuery = z.object({
  lat: z.coerce.number('Latitude is required').min(-90, 'Latitude: −90 to 90').max(90, 'Latitude: −90 to 90'),
  lng: z.coerce.number('Longitude is required').min(-180, 'Longitude: −180 to 180').max(180, 'Longitude: −180 to 180'),
  lang,
});

export const notificationsQuery = z
  .object({
    page,
    limit,
    unread: flag,
    read: flag,
    type: z
      .string()
      .trim()
      .optional()
      .transform((v) =>
        v
          ? [
              ...new Set(
                v
                  .split(',')
                  .map((x) => x.trim().toUpperCase())
                  .filter(Boolean),
              ),
            ]
          : undefined,
      )
      .pipe(
        z
          .array(z.string().regex(/^[A-Z_]{2,60}$/, 'type: letters and _ only'))
          .max(10, 'type: at most 10 values')
          .optional(),
      ),
    lang,
  })
  .refine((q) => !(q.unread === 'true' && q.read === 'true'), { message: 'Use either unread or read', path: ['read'] });

export const legalTypeParam = z.object({ type: z.string().regex(/^[a-z]{2,20}$/, 'Page not found') });

// ── C21b admin edit ─────────────────────────────────────────────────────────
const UNSAFE_HTML = /<script|<iframe|<object|<embed|javascript:|\son\w+\s*=/i;
const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);

export const updateLegalPageSchema = z
  .strictObject({
    title: z.strictObject({ en: z.string().trim().min(2).max(150), mr: optText(150), hi: optText(150) }),
    contentHtml: z.strictObject({ en: z.string().trim().min(1).max(15000), mr: optText(15000), hi: optText(15000) }),
    version: z.iso.date('version: a date as YYYY-MM-DD').optional(),
    reason: optText(250),
  })
  .superRefine((v, ctx) => {
    for (const l of LANG_CODES) {
      const html = v.contentHtml[l];
      if (html && UNSAFE_HTML.test(html))
        ctx.addIssue({ code: 'custom', path: ['contentHtml', l], message: 'Scripts and embedded content are not allowed' });
    }
  });

export type AppConfigQuery = z.infer<typeof appConfigQuery>;
export type DistrictsQuery = z.infer<typeof districtsQuery>;
export type VillagesQuery = z.infer<typeof villagesQuery>;
export type MastersQuery = z.infer<typeof mastersQuery>;
export type GeocodeQuery = z.infer<typeof geocodeQuery>;
export type NotificationsQuery = z.infer<typeof notificationsQuery>;
export type UpdateLegalPageInput = z.infer<typeof updateLegalPageSchema>;
