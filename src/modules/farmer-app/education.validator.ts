import type { Request } from 'express';
import { z } from 'zod';
import type { OwnFarmer } from './farmer-app.service';

/**
 * Farmer App API group "education": mandatory education (F3.1–F3.8), dashboard (F4.1) and weather (F4.2).
 * Request schemas and the app language rule.
 */
export const APP_LANGS = ['mr', 'hi', 'en'] as const;
export type AppLang = (typeof APP_LANGS)[number];
const isLang = (v: unknown): v is AppLang => typeof v === 'string' && (APP_LANGS as readonly string[]).includes(v);

const lang = z.enum(APP_LANGS, 'Use lang=mr, hi or en').optional();
/** `?lang=` only (F3.2, F3.3, F3.5, F3.6, F4.1). */
export const langOnlyQuery = z.object({ lang });
export type LangOnlyQuery = z.infer<typeof langOnlyQuery>;

/**
 * The response language: `?lang=` → the first Accept-Language tag when it is mr / hi / en → the farmer's app language
 * → English. Text without a translation falls back to English (inLang).
 */
export function appLang(req: Request, me: Pick<OwnFarmer, 'language'>): AppLang {
  const q = (req.validatedQuery as { lang?: unknown } | undefined)?.lang ?? req.query.lang;
  if (isLang(q)) return q;
  const header = req.header('Accept-Language')?.split(',')[0]?.split(';')[0]?.trim().toLowerCase().split('-')[0];
  if (isLang(header)) return header;
  if (isLang(me.language)) return me.language;
  return 'en';
}

const sec = (label: string) => z.number(`${label} must be a number`).int(`${label}: whole seconds`).min(0, `${label} cannot be negative`);
/**
 * A device time sent by older app builds. Learning is online only (SCT Q91): the server time always decides, so the
 * value is accepted (an ISO date-time, any value) and never used as a time.
 */
const deviceTime = (label: string) => z.iso.datetime({ offset: true, message: `${label}: an ISO date-time` });

const range = z
  .strictObject({ fromSec: sec('fromSec'), toSec: sec('toSec') })
  .refine((r) => r.toSec >= r.fromSec, { message: 'toSec cannot be before fromSec', path: ['toSec'] });

export const VIDEO_EVENT_TYPES = ['SEEK_FORWARD', 'SEEK_BACKWARD', 'PAUSE', 'PLAY', 'EXIT', 'END'] as const;
export type VideoEventType = (typeof VIDEO_EVENT_TYPES)[number];

const videoEvent = z
  .strictObject({
    type: z.enum(VIDEO_EVENT_TYPES, `Event type: one of ${VIDEO_EVENT_TYPES.join(', ')}`),
    fromSec: sec('fromSec').optional(),
    toSec: sec('toSec').optional(),
    atSec: sec('atSec').optional(),
    /** Accepted and ignored as a time (server time is stored); only part of the event's de-duplication identity. */
    at: deviceTime('at').optional(),
  })
  .superRefine((e, ctx) => {
    if (e.type !== 'SEEK_FORWARD' && e.type !== 'SEEK_BACKWARD') return;
    if (e.fromSec === undefined) ctx.addIssue({ code: 'custom', path: ['fromSec'], message: 'A seek needs fromSec' });
    if (e.toSec === undefined) ctx.addIssue({ code: 'custom', path: ['toSec'], message: 'A seek needs toSec' });
  });

/** F3.4 (online only; idempotent by construction: interval union, per-session max, deduplicated events). */
export const videoProgressSchema = z.strictObject({
  sessionId: z.string('sessionId is required').trim().min(1, 'sessionId is required').max(64, 'sessionId: at most 64 characters'),
  positionSec: sec('positionSec'),
  segments: z.array(range, 'segments must be a list').max(200, 'At most 200 segments per call'),
  events: z.array(videoEvent, 'events must be a list').max(200, 'At most 200 events per call').default([]),
});
export type VideoProgressInput = z.infer<typeof videoProgressSchema>;
export type VideoEventInput = VideoProgressInput['events'][number];

/** F3.7 (online only). */
export const articleProgressSchema = z.strictObject({
  maxScrollPercent: z.number('maxScrollPercent must be a number').min(0, 'maxScrollPercent: 0–100').max(100, 'maxScrollPercent: 0–100'),
  timeSpentSec: sec('timeSpentSec').max(86_400, 'timeSpentSec: at most 86400'),
  sessionId: z.string().trim().min(1, 'sessionId: 1–64 characters').max(64, 'sessionId: 1–64 characters').optional(),
});
export type ArticleProgressInput = z.infer<typeof articleProgressSchema>;

/** F3.8 (🔒 optional Idempotency-Key; online only). maxScrollPercent must be 100 (checked by the service, 422). */
export const markReadSchema = z.strictObject({
  maxScrollPercent: z.number('maxScrollPercent must be a number').min(0, 'maxScrollPercent: 0–100').max(100, 'maxScrollPercent: 0–100'),
  timeSpentSec: sec('timeSpentSec').max(604_800, 'timeSpentSec: at most 604800'),
  /** Accepted from older app builds and ignored: the Read time is always the server time (SCT Q91). */
  readAtDevice: deviceTime('readAtDevice').optional(),
});
export type MarkReadInput = z.infer<typeof markReadSchema>;

const coordinate = (label: string, max: number) =>
  z.coerce.number(`${label} must be a number`).min(-max, `${label}: −${max} to ${max}`).max(max, `${label}: −${max} to ${max}`);

/** F4.2: lat + lng (current location), or farmId, or nothing (registered farm pin → registered village). */
export const weatherQuery = z
  .object({
    lat: coordinate('lat', 90).optional(),
    lng: coordinate('lng', 180).optional(),
    farmId: z.uuid('Invalid farmId').optional(),
    refresh: z
      .enum(['true', 'false'], 'refresh: true or false')
      .optional()
      .transform((v) => v === 'true'),
    lang,
  })
  .superRefine((q, ctx) => {
    if ((q.lat === undefined) !== (q.lng === undefined))
      ctx.addIssue({ code: 'custom', path: [q.lat === undefined ? 'lat' : 'lng'], message: 'Send both lat and lng.' });
    else if (q.lat !== undefined && q.farmId)
      ctx.addIssue({ code: 'custom', path: ['farmId'], message: 'Use either lat and lng or farmId.' });
  });
export type WeatherQuery = z.infer<typeof weatherQuery>;
