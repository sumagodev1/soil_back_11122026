import type { ContentKind } from '@prisma/client';
import { z } from 'zod';
import { distributorAudienceSchema } from '../notifications/notifications.validator';
import { BANNER_SCREENS, SLUGS, TECH_LIMITS } from './content.catalog';
import { listQuerySchema } from '../../utils/pagination';

/** Text in English (required unless `optionalEn`) with optional Marathi and Hindi; same length rules for each. */
function lang(min: number, max: number, what: string, optionalEn = false) {
  const msg = `${what}: ${min}–${max.toLocaleString('en-IN')} characters`;
  const opt = z
    .string()
    .trim()
    .max(max, msg)
    .optional()
    .transform((v) => v || undefined)
    .refine((v) => v === undefined || v.length >= min, msg);
  return z.strictObject({ en: optionalEn ? opt : z.string().trim().min(min, msg).max(max, msg), mr: opt, hi: opt });
}
const key = z.string().trim().min(5).max(200);
const day = z.iso.date('Use YYYY-MM-DD');
/** Omitted: a new item goes to the end; an edit keeps its place. */
const sequence = z.number().int().min(0).max(10000).optional();
const tags = z
  .array(z.string().trim().toLowerCase().min(1).max(30))
  .max(10, 'Up to 10 tags')
  .default([])
  .transform((t) => [...new Set(t)]);
const ids = (max: number) =>
  z
    .array(z.uuid())
    .max(max)
    .default([])
    .transform((t) => [...new Set(t)]);
const video = {
  videoKey: key,
  durationSec: z
    .number()
    .int('Whole seconds')
    .min(1, 'Duration is required')
    .max(6 * 3600),
};
const minRead = z.number().int().min(0).max(3600).nullable().default(null);

const SCHEMAS = {
  FARMER_VIDEO: z.strictObject({
    title: lang(3, 120, 'Title'),
    body: lang(0, 2000, 'Description', true).prefault({ en: undefined }),
    ...video,
    thumbnailKey: key,
    sequence,
    isMandatory: z.boolean().default(true),
  }),
  FARMER_ARTICLE: z.strictObject({
    title: lang(3, 120, 'Title'),
    body: lang(20, 20000, 'Article'),
    thumbnailKey: key,
    readMinutes: z.number().int().min(1).max(120).nullable().default(null),
    minReadSeconds: minRead,
    sequence,
    isMandatory: z.boolean().default(true),
  }),
  DIST_VIDEO: z.strictObject({
    title: lang(5, 150, 'Title'),
    body: lang(0, 2000, 'Description', true).prefault({ en: undefined }),
    language: z.enum(['en', 'mr', 'hi']),
    ...video,
    thumbnailKey: key,
    audience: distributorAudienceSchema,
    dueDate: day.nullable().default(null),
    sequence,
  }),
  DIST_ARTICLE: z.strictObject({
    title: lang(5, 150, 'Title'),
    body: lang(20, 20000, 'Article'),
    language: z.enum(['en', 'mr', 'hi']),
    thumbnailKey: key,
    minReadSeconds: minRead,
    audience: distributorAudienceSchema,
    dueDate: day.nullable().default(null),
    sequence,
  }),
  KNOWLEDGE_VIDEO: z.strictObject({
    title: lang(3, 150, 'Title'),
    body: lang(0, 2000, 'Description', true).prefault({ en: undefined }),
    ...video,
    thumbnailKey: key,
    tags,
    cropIds: ids(50),
    isPinned: z.boolean().default(false),
  }),
  KNOWLEDGE_ARTICLE: z.strictObject({
    title: lang(3, 150, 'Title'),
    body: lang(20, 20000, 'Article'),
    thumbnailKey: key,
    readMinutes: z.number().int().min(1).max(120).nullable().default(null),
    tags,
    cropIds: ids(50),
    isPinned: z.boolean().default(false),
  }),
  FAQ: z.strictObject({
    title: lang(5, 300, 'Question'),
    body: lang(5, 3000, 'Answer'),
    tags,
    cropIds: ids(50),
    isPinned: z.boolean().default(false),
    sequence,
  }),
  TECHNOLOGY: z.strictObject({
    section: z.enum(Object.keys(TECH_LIMITS) as [string, ...string[]]),
    title: lang(3, 120, 'Title'),
    body: lang(10, 5000, 'Text'),
    thumbnailKey: key.nullable().default(null),
    videoKey: key.nullable().default(null),
    durationSec: z
      .number()
      .int()
      .min(1)
      .max(6 * 3600)
      .nullable()
      .default(null),
    sequence,
  }),
  CROP_GUIDANCE: z.strictObject({
    cropId: z.uuid(),
    categoryId: z.uuid(),
    stageId: z.uuid().nullable().default(null),
    title: lang(3, 120, 'Title'),
    body: lang(10, 10000, 'Guidance'),
    thumbnailKey: key.nullable().default(null),
    productIds: ids(20),
    relatedIds: ids(20),
    sequence,
  }),
  BANNER: z
    .strictObject({
      title: lang(3, 80, 'Banner name'),
      imageKeys: z.strictObject({ en: key, mr: key.optional(), hi: key.optional() }),
      linkScreen: z.enum(Object.keys(BANNER_SCREENS) as [string, ...string[]]).default('NONE'),
      linkParams: z.record(z.string(), z.string().trim().min(1).max(100)).default({}),
      startDate: day,
      endDate: day.nullable().default(null),
      sequence,
    })
    .refine((b) => !b.endDate || b.endDate >= b.startDate, { message: 'End date must be on or after the start date', path: ['endDate'] })
    .refine((b) => BANNER_SCREENS[b.linkScreen]!.every((p) => b.linkParams[p]), {
      message: 'Fill in what the link opens',
      path: ['linkParams'],
    })
    .refine((b) => b.linkScreen !== 'EDU_CONTENT' || ['VIDEOS', 'ARTICLES'].includes(b.linkParams.tab ?? ''), {
      message: 'Tab: VIDEOS or ARTICLES',
      path: ['linkParams', 'tab'],
    }),
} satisfies Record<ContentKind, z.ZodType>;

export function schemaFor(kind: ContentKind) {
  return SCHEMAS[kind];
}
export type ContentInput = z.infer<(typeof SCHEMAS)[ContentKind]>;

export const kindParams = z.object({ kind: z.enum(SLUGS) });
export const itemParams = z.object({ kind: z.enum(SLUGS), id: z.uuid() });
export const versionParams = z.object({ kind: z.enum(SLUGS), id: z.uuid(), version: z.coerce.number().int().min(1) });

/** Default order: newest first (createdAt desc). sortBy=sequence&sortOrder=asc is the app order (pinned first). */
export const listContentQuery = listQuerySchema(['sequence', 'updatedAt', 'createdAt', 'publishedAt'], 'createdAt', {
  status: z.enum(['DRAFT', 'IN_REVIEW', 'PUBLISHED', 'ARCHIVED']).optional(),
  /** Shown in the app now. */
  live: z.enum(['true', 'false']).optional(),
  cropId: z.uuid().optional(),
  section: z.enum(Object.keys(TECH_LIMITS) as [string, ...string[]]).optional(),
  tag: z.string().trim().toLowerCase().max(30).optional(),
});
export type ListContentQuery = z.infer<typeof listContentQuery>;

export const workflowSchema = z
  .strictObject({
    action: z.enum(['submit_review', 'return_draft', 'publish', 'archive', 'unpublish', 'restore']),
    /** Publishing a replacement of live educational content: users must watch / read again (farmer) or are reassigned (distributor). */
    requireRedo: z.boolean().optional(),
    note: z.string().trim().max(500).optional(),
    /** The updatedAt of the copy the user looked at: the action is refused if the item changed since. */
    expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((w) => w.action !== 'return_draft' || (w.note?.length ?? 0) >= 5, {
    message: 'Say what to change (5–500 characters)',
    path: ['note'],
  });
export type WorkflowInput = z.infer<typeof workflowSchema>;

export const reorderSchema = z.strictObject({ ids: z.array(z.uuid()).min(1).max(500) });
export const moveSchema = z.strictObject({ direction: z.enum(['up', 'down']) });

export const progressQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),
  status: z.enum(['NOT_STARTED', 'IN_PROGRESS', 'SUMMARY_NOTE_PENDING', 'COMPLETED', 'OVERDUE']).optional(),
  format: z.enum(['json', 'csv']).default('json'),
});
export type ProgressQuery = z.infer<typeof progressQuery>;
export const profileProgressParams = z.object({ app: z.enum(['farmer', 'distributor']), profileId: z.uuid() });
