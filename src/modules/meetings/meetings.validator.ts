import { z } from 'zod';
import { audienceSchema } from '../notifications/notifications.validator';
import { csvList, fromBeforeTo, fromBeforeToIssue } from '../support/support.validator';

/**
 * Meetings (Zoom) for farmers and distributors (Admin Panel §10.1, DA27–DA28; Farmer App F8; Distributor App
 * D13.1–D13.3). Shapes: frontend/src/api/meetings.api.ts. Rules that depend on the app or on Settings (agenda
 * and host lengths, durations, audience per app) are checked by the service with the same field names.
 */
export const MEETING_APPS = ['FARMER', 'DISTRIBUTOR'] as const;
export const MEETING_TYPES = ['GROUP', 'ONE_TO_ONE'] as const;
export const MEETING_STATUSES = ['SCHEDULED', 'LIVE', 'COMPLETED', 'CANCELLED'] as const;

const day = z.iso.date('Use YYYY-MM-DD');
const meetingApp = z.enum(MEETING_APPS, 'Choose the farmer or distributor meetings.');
const optionalText = (max: number, label: string) =>
  z
    .string()
    .trim()
    .max(max, `${label}: at most ${max} characters`)
    .nullable()
    .optional()
    .transform((v) => v || null);
const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();

/** The audience of a meeting (same engine as admin messages; per-app rules in the service). */
export const meetingAudienceSchema = audienceSchema;

const meetingFields = {
  title: z
    .string('Enter a title (5–100 characters).')
    .trim()
    .min(5, 'Enter a title (5–100 characters).')
    .max(100, 'Enter a title (5–100 characters).'),
  /** FARMER ≤ 500, DISTRIBUTOR ≤ 1000; '' = none. */
  agenda: optionalText(1000, 'Agenda'),
  /** IST date, today or later. */
  date: day,
  /** IST HH:mm. */
  startTime: z.string('Enter the start time.').regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24-hour).'),
  /** FARMER: one of config.farmer.durations; DISTRIBUTOR: 5 … zoom.maxDurationMinutes. */
  durationMinutes: z.number('Choose the duration.').int('Duration must be whole minutes.'),
  /** FARMER optional ≤ 60; DISTRIBUTOR required 2–100. */
  hostName: optionalText(100, 'Host name'),
  audience: meetingAudienceSchema,
  /** true after a 409 OVER_CAPACITY: schedule anyway. */
  confirmOverCapacity: z.boolean().default(false),
};

export const createMeetingSchema = z.strictObject({
  app: z.enum(MEETING_APPS, 'Choose Farmer or Distributor.'),
  type: z.enum(MEETING_TYPES, 'Choose Group or One-to-One.'),
  ...meetingFields,
});
export type CreateMeetingInput = z.infer<typeof createMeetingSchema>;

/** App and type cannot change on edit (extra keys → 422). */
export const updateMeetingSchema = z.strictObject({ ...meetingFields, expectedUpdatedAt });
export type UpdateMeetingInput = z.infer<typeof updateMeetingSchema>;

export const cancelMeetingSchema = z.strictObject({
  /** DISTRIBUTOR required 3–500; FARMER optional ≤ 500. */
  reason: optionalText(500, 'Reason'),
  expectedUpdatedAt,
});
export type CancelMeetingInput = z.infer<typeof cancelMeetingSchema>;

export const audiencePreviewSchema = z.strictObject({
  app: z.enum(MEETING_APPS, 'Choose Farmer or Distributor.'),
  audience: meetingAudienceSchema,
});
export type AudiencePreviewInput = z.infer<typeof audiencePreviewSchema>;

export const appQuery = z.object({ app: meetingApp });

const search = z
  .string()
  .trim()
  .max(100)
  .optional()
  .transform((v) => v || undefined);

export const candidatesQuery = z.object({
  app: meetingApp,
  search,
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type CandidatesQuery = z.infer<typeof candidatesQuery>;

export const meetingsQuery = z
  .object({
    app: meetingApp,
    /** UPCOMING: not cancelled, not ended (start asc). PAST: ended or cancelled (start desc). ALL (default; start desc). */
    period: z.enum(['UPCOMING', 'PAST', 'ALL']).default('ALL'),
    /** Comma list of SCHEDULED, LIVE, COMPLETED, CANCELLED. */
    status: csvList(MEETING_STATUSES).optional(),
    type: z.enum(MEETING_TYPES).optional(),
    /** IST start date on or after. */
    from: day.optional(),
    /** IST start date on or before. */
    to: day.optional(),
    /** Title, host, one-to-one participant name / code. */
    search,
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type MeetingsQuery = z.infer<typeof meetingsQuery>;

const participationFilters = {
  status: z.enum(['JOINED', 'NOT_JOINED']).optional(),
  /** Name, mobile, code. */
  search,
};
export const participationQuery = z.object({
  ...participationFilters,
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type ParticipationQuery = z.infer<typeof participationQuery>;

export const participationExportQuery = z.object({
  ...participationFilters,
  format: z.enum(['csv'], 'Only format=csv is available'),
});
export type ParticipationExportQuery = z.infer<typeof participationExportQuery>;

export const farmerMeetingsQuery = z.object({
  type: z.enum(MEETING_TYPES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type FarmerMeetingsQuery = z.infer<typeof farmerMeetingsQuery>;

// ── Apps ────────────────────────────────────────────────────────────────────
export const farmerAppMeetingsQuery = z.object({
  tab: z.enum(['UPCOMING', 'PAST'], 'Choose UPCOMING or PAST'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type AppMeetingsQuery = z.infer<typeof farmerAppMeetingsQuery>;

export const distributorAppMeetingsQuery = z.object({
  tab: z.enum(['UPCOMING', 'PAST'], 'Choose UPCOMING or PAST').default('UPCOMING'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
