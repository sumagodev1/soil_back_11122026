import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';
import { mobileSchema, optionalText, personName, profileListQuery, todayIst } from '../profiles/profiles.shared';
import { parseYouTubeUrl, YOUTUBE_URL_MESSAGE } from './farmers.youtube';

const date = z.iso
  .date('Use YYYY-MM-DD')
  .transform((v) => new Date(`${v}T00:00:00Z`))
  .refine((d) => d < new Date(), 'Date of birth must be in the past')
  .nullable()
  .optional();
const lat = z.number().min(-90).max(90).nullable().optional();
const lng = z.number().min(-180).max(180).nullable().optional();
/** A calendar day (YYYY-MM-DD) in India. */
const istDay = z.iso.date('Use YYYY-MM-DD');
const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();
const reason = z.string().trim().min(5, 'Reason: 5–500 characters').max(500, 'Reason: 5–500 characters');

/** Filters shared by GET /farmers and GET /farmers/export. */
const farmerFilters = {
  /** Farmers in this location or anywhere inside it (state, district, taluka or village). */
  locationId: z.uuid().optional(),
  /** An Officer's farmers, or 'none' for farmers with no Officer. */
  officerId: z.union([z.uuid(), z.literal('none')]).optional(),
  /** A Distributor's farmers, or 'none' for farmers with no Distributor. */
  distributorId: z.union([z.uuid(), z.literal('none')]).optional(),
  source: z.enum(['MANUAL', 'APP']).optional(),
  /** Registered within the `farmer.newBadgeDays` setting (true) or before it (false). */
  isNew: booleanQuery.optional(),
  /** Registered on or after this day (IST). */
  registeredFrom: istDay.optional(),
  /** Registered on or before this day (IST). */
  registeredTo: istDay.optional(),
};
const fromBeforeTo = (v: { registeredFrom?: string; registeredTo?: string }) =>
  !v.registeredFrom || !v.registeredTo || v.registeredFrom <= v.registeredTo;
const fromBeforeToIssue = { message: 'Registered from must be on or before registered to', path: ['registeredTo'] };

export const listFarmersQuery = profileListQuery(['createdAt', 'code', 'firstName', 'mobile'], farmerFilters).refine(
  fromBeforeTo,
  fromBeforeToIssue,
);

export const exportFarmersQuery = profileListQuery(['createdAt', 'code', 'firstName', 'mobile'], {
  ...farmerFilters,
  format: z.enum(['csv'], 'Only format=csv is available'),
}).refine(fromBeforeTo, fromBeforeToIssue);

const fields = {
  firstName: personName,
  lastName: optionalText(100),
  mobile: mobileSchema,
  dateOfBirth: date,
  villageId: z.uuid(),
  officerId: z.uuid().nullable().optional(),
  distributorId: z.uuid().nullable().optional(),
  farmLatitude: lat,
  farmLongitude: lng,
  // Step 13 record fields.
  /** A FARMER_PHOTO upload of yours (presign → PUT → send the fileKey); null removes the photo. */
  photoKey: z.string().trim().min(1).max(300).nullable().optional(),
  /** The mobile is also the farmer's WhatsApp number; the server sets whatsappConfirmedAt. */
  whatsappConfirmed: z.boolean().nullable().optional(),
  address: optionalText(200),
  farmAddress: optionalText(300),
  language: z.enum(['en', 'hi', 'mr']).nullable().optional(),
};
const pinTogether = (v: { farmLatitude?: number | null; farmLongitude?: number | null }) =>
  (v.farmLatitude == null) === (v.farmLongitude == null);

export const createFarmerSchema = z
  .strictObject({ ...fields, userId: z.uuid().nullable().optional() })
  .refine(pinTogether, { message: 'Give both latitude and longitude, or neither', path: ['farmLatitude'] });

export const updateFarmerSchema = z
  .strictObject({
    ...fields,
    firstName: personName.optional(),
    mobile: mobileSchema.optional(),
    villageId: z.uuid().optional(),
    /** The updatedAt of the farmer the form loaded: 409 when someone else changed it since. */
    expectedUpdatedAt,
  })
  .refine((v) => v.farmLatitude === undefined || v.farmLongitude === undefined || pinTogether(v), {
    message: 'Give both latitude and longitude, or neither',
    path: ['farmLatitude'],
  });

// ── Unassigned queue, reassignment ───────────────────────────────────────────
export const unassignedQuery = listQuerySchema(['createdAt', 'code', 'firstName'], 'createdAt', {
  /** Which side is missing: officer reasons only, distributor reasons only, or any (default). */
  missing: z.enum(['officer', 'distributor', 'any']).default('any'),
  locationId: z.uuid().optional(),
  source: z.enum(['MANUAL', 'APP']).optional(),
  /** Oldest first by default: the longest-waiting farmers come first. */
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
});

const oneOfBoth = (v: { officerId?: string; distributorId?: string }) => !!v.officerId || !!v.distributorId;
const oneOfBothIssue = { message: 'Choose an Officer and/or a Distributor', path: ['officerId'] };

export const reassignSchema = z
  .strictObject({
    officerId: z.uuid('Invalid officer id').optional(),
    distributorId: z.uuid('Invalid distributor id').optional(),
    reason,
    expectedUpdatedAt,
  })
  .refine(oneOfBoth, oneOfBothIssue);

export const bulkAssignSchema = z
  .strictObject({
    farmerIds: z
      .array(z.uuid('Invalid farmer id'))
      .min(1, 'Choose 1–100 farmers')
      .max(100, 'Choose 1–100 farmers')
      .refine((ids) => new Set(ids).size === ids.length, 'Each farmer may appear only once'),
    officerId: z.uuid('Invalid officer id').optional(),
    distributorId: z.uuid('Invalid distributor id').optional(),
    reason,
  })
  .refine(oneOfBoth, oneOfBothIssue);

// ── Activity ────────────────────────────────────────────────────────────────
const isoDateTime = z.iso.datetime({ offset: true });
/**
 * Activity paging cursor: the previous page's opaque nextBefore ("<ISO time>|<event id>", events after it in
 * the timeline order: time desc, then event id desc), or a plain ISO time (events strictly before it).
 */
const activityCursor = z
  .string()
  .max(200)
  .transform((v, ctx) => {
    const bar = v.indexOf('|');
    const iso = bar < 0 ? v : v.slice(0, bar);
    const id = bar < 0 ? undefined : v.slice(bar + 1);
    if (!isoDateTime.safeParse(iso).success || (id !== undefined && !/^[a-z]+:[0-9a-f-]{1,100}$/.test(id))) {
      ctx.addIssue({ code: 'custom', message: 'Use the nextBefore of the previous page' });
      return z.NEVER;
    }
    return { at: new Date(iso), id };
  });

export const activityQuery = z.object({
  /** The previous page's nextBefore (opaque), or an ISO time. */
  before: activityCursor.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// ── Private notes ───────────────────────────────────────────────────────────
const noteBody = z.string().trim().min(1, 'Note: 1–2000 characters').max(2000, 'Note: 1–2000 characters');
export const noteSchema = z.strictObject({ body: noteBody });
export const noteEditSchema = z.strictObject({ body: noteBody, expectedUpdatedAt });
export const noteParams = z.object({ id: z.uuid('Invalid id'), noteId: z.uuid('Invalid note id') });

// ── My Videos ───────────────────────────────────────────────────────────────
/** A youtube.com / youtu.be video link, turned into { videoId, url (canonical), thumbnailUrl }. */
const youtubeUrl = z
  .string(YOUTUBE_URL_MESSAGE)
  .trim()
  .max(500, YOUTUBE_URL_MESSAGE)
  .transform((v, ctx) => {
    const parsed = parseYouTubeUrl(v);
    if (!parsed) {
      ctx.addIssue({ code: 'custom', message: YOUTUBE_URL_MESSAGE });
      return z.NEVER;
    }
    return parsed;
  });
const videoTitle = z.string().trim().min(1, 'Title: 1–200 characters').max(200, 'Title: 1–200 characters');
export const videoPreviewSchema = z.strictObject({ url: youtubeUrl });
export const addVideoSchema = z.strictObject({ url: youtubeUrl, title: videoTitle.optional() });
export const editVideoSchema = z
  .strictObject({ url: youtubeUrl.optional(), title: videoTitle.optional() })
  .refine((v) => v.url !== undefined || v.title !== undefined, { message: 'Change the link or the title', path: ['url'] });
export const videoParams = z.object({ id: z.uuid('Invalid id'), videoId: z.uuid('Invalid video id') });

// ── Documents ───────────────────────────────────────────────────────────────
export const DOCUMENT_TYPES = ['SOIL_REPORT', 'PRODUCT_BILL', 'FARM_PHOTO'] as const;
/** Files per upload: soil reports ≤ 5, bills and photos ≤ 10 (Development Plan §13.1.5). */
export const MAX_FILES: Record<(typeof DOCUMENT_TYPES)[number], number> = { SOIL_REPORT: 5, PRODUCT_BILL: 10, FARM_PHOTO: 10 };

export const documentsQuery = z.object({ type: z.enum(DOCUMENT_TYPES).optional() });

const pastDay = istDay.nullable().optional();
export const documentSchema = z
  .strictObject({
    type: z.enum(DOCUMENT_TYPES),
    fileKeys: z
      .array(z.string().trim().min(1).max(300))
      .min(1, 'Add at least one file')
      .max(10, 'Up to 10 files per upload')
      .refine((keys) => new Set(keys).size === keys.length, 'Each file may appear only once'),
    reportDate: pastDay,
    labName: optionalText(100),
    purchaseDate: pastDay,
    note: optionalText(300),
  })
  .superRefine((v, ctx) => {
    const max = MAX_FILES[v.type];
    if (v.fileKeys.length > max) ctx.addIssue({ code: 'custom', path: ['fileKeys'], message: `Up to ${max} files per upload` });
    if (v.type !== 'SOIL_REPORT') {
      if (v.reportDate) ctx.addIssue({ code: 'custom', path: ['reportDate'], message: 'Report date is for soil reports only' });
      if (v.labName) ctx.addIssue({ code: 'custom', path: ['labName'], message: 'Lab name is for soil reports only' });
    }
    if (v.type !== 'PRODUCT_BILL' && v.purchaseDate)
      ctx.addIssue({ code: 'custom', path: ['purchaseDate'], message: 'Purchase date is for product bills only' });
    const today = todayIst();
    for (const k of ['reportDate', 'purchaseDate'] as const) {
      if (v[k] && v[k] > today) ctx.addIssue({ code: 'custom', path: [k], message: 'The date cannot be in the future' });
    }
  });

export type ListFarmersQuery = z.infer<typeof listFarmersQuery>;
export type ExportFarmersQuery = z.infer<typeof exportFarmersQuery>;
export type CreateFarmerInput = z.infer<typeof createFarmerSchema>;
export type UpdateFarmerInput = z.infer<typeof updateFarmerSchema>;
export type UnassignedQuery = z.infer<typeof unassignedQuery>;
export type ReassignInput = z.infer<typeof reassignSchema>;
export type BulkAssignInput = z.infer<typeof bulkAssignSchema>;
export type ActivityQuery = z.infer<typeof activityQuery>;
export type AddVideoInput = z.infer<typeof addVideoSchema>;
export type EditVideoInput = z.infer<typeof editVideoSchema>;
export type DocumentInput = z.infer<typeof documentSchema>;
