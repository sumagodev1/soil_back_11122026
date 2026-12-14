import type { Request } from 'express';
import { z } from 'zod';

/**
 * Distributor App learning (D9.1–D9.9; PRD Module 11): request schemas and the response-language rule.
 */
export const LEARNING_LANGS = ['en', 'mr', 'hi'] as const;
export type LearningLang = (typeof LEARNING_LANGS)[number];
const isLang = (v: unknown): v is LearningLang => typeof v === 'string' && (LEARNING_LANGS as readonly string[]).includes(v);

const lang = z.enum(LEARNING_LANGS, 'Use lang=en, mr or hi').optional();
export const learningLangQuery = z.object({ lang });

/** D9.2 / D9.6: tab PENDING (not completed) or COMPLETED; omitted = both. */
export const learningListQuery = z.object({
  status: z.enum(['PENDING', 'COMPLETED'], 'Use status=PENDING or COMPLETED').optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  lang,
});
export type LearningListQuery = z.infer<typeof learningListQuery>;

/** Title language: `?lang=` → the first Accept-Language tag when it is en / mr / hi → English (English fallback per text). */
export function learningLang(req: Request): LearningLang {
  const q = (req.validatedQuery as { lang?: unknown } | undefined)?.lang ?? req.query.lang;
  if (isLang(q)) return q;
  const header = req.header('Accept-Language')?.split(',')[0]?.split(';')[0]?.trim().toLowerCase().split('-')[0];
  return isLang(header) ? header : 'en';
}

const MAX_SEC = 86_400;
const sec = (label: string) =>
  z.number(`${label} must be a number`).min(0, `${label} cannot be negative`).max(MAX_SEC, `${label} is too large`);

const segment = z
  .strictObject({ fromSec: sec('fromSec'), toSec: sec('toSec') })
  .refine((r) => r.toSec >= r.fromSec, { message: 'toSec cannot be before fromSec', path: ['toSec'] });

/** D9.4: sent every 10 s while playing and on pause / close / background. */
export const videoProgressSchema = z.strictObject({
  sessionId: z.string('sessionId is required').trim().min(1, 'sessionId is required').max(64, 'sessionId: up to 64 characters'),
  positionSec: sec('positionSec'),
  furthestWatchedSec: sec('furthestWatchedSec'),
  /** Played in the foreground since the last call; may be empty (e.g. on pause). */
  watchedSegments: z.array(segment, 'watchedSegments must be a list').max(500, 'Up to 500 segments per call'),
});
export type VideoProgressInput = z.infer<typeof videoProgressSchema>;

export const SUMMARY_NOTE_LENGTH = 'Summary note must be 50–1000 characters.';
/** D9.5: 50–1000 characters, counted after trimming. */
export const summaryNoteSchema = z.strictObject({
  note: z.string(SUMMARY_NOTE_LENGTH).trim().min(50, SUMMARY_NOTE_LENGTH).max(1000, SUMMARY_NOTE_LENGTH),
});
export type SummaryNoteInput = z.infer<typeof summaryNoteSchema>;

const scroll = z.number('maxScrollPercent must be a number').min(0, 'maxScrollPercent: 0–100').max(100, 'maxScrollPercent: 0–100');
const spent = z
  .number('timeSpentSec must be a number')
  .min(0, 'timeSpentSec cannot be negative')
  .max(10_000_000, 'timeSpentSec is too large');

/** D9.8: total foreground reading time and the deepest scroll reached. */
export const articleProgressSchema = z.strictObject({ maxScrollPercent: scroll, timeSpentSec: spent });
export type ArticleProgressInput = z.infer<typeof articleProgressSchema>;

/** D9.9: no body, or both values as a last progress update. */
export const markReadSchema = z.strictObject({ maxScrollPercent: scroll.optional(), timeSpentSec: spent.optional() });
export type MarkReadInput = z.infer<typeof markReadSchema>;
