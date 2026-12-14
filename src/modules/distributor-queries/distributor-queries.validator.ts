import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';
import { csvList, fromBeforeTo, fromBeforeToIssue, textOf } from '../support/support.validator';

/** Distributor queries (Admin Panel §8.9 / DA30; Distributor App Module 17, D13.4–D13.7). */
export const QUERY_STATUSES = ['OPEN', 'REPLIED', 'CLOSED'] as const;
const day = z.iso.date('Use YYYY-MM-DD');
const fileKey = z.string().trim().min(1).max(300).optional();

// ── Admin Panel ─────────────────────────────────────────────────────────────
/** Default order: newest query first (createdAt desc); sortBy=lastMessageAt sorts by the latest message. */
export const queriesQuery = listQuerySchema(['createdAt', 'lastMessageAt'], 'createdAt', {
  /** Comma list; default OPEN,REPLIED. */
  status: csvList(QUERY_STATUSES).optional(),
  /** A distributor_query_category value. */
  categoryId: z.uuid().optional(),
  distributorId: z.uuid().optional(),
  /** Created on or after this IST date. */
  from: day.optional(),
  /** Created on or before this IST date. */
  to: day.optional(),
}).refine(fromBeforeTo, fromBeforeToIssue);
export type QueriesQuery = z.infer<typeof queriesQuery>;

export const queryReplySchema = z.strictObject({
  body: textOf('Reply', 10, 1000),
  /** A QUERY_ATTACHMENT upload of yours (JPG / PNG / PDF). */
  attachmentFileKey: fileKey,
});
export type QueryReplyInput = z.infer<typeof queryReplySchema>;

export const closeQuerySchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .max(500, 'Reason: at most 500 characters')
    .optional()
    .transform((v) => v || undefined),
});
export type CloseQueryInput = z.infer<typeof closeQuerySchema>;

// ── Distributor app ─────────────────────────────────────────────────────────
export const ownQueriesQuery = z.object({
  /** One status or a comma list. */
  status: csvList(QUERY_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type OwnQueriesQuery = z.infer<typeof ownQueriesQuery>;

export const raiseQuerySchema = z.strictObject({
  /** An active distributor_query_category value. */
  categoryId: z.uuid('Choose a category'),
  subject: textOf('Subject', 5, 100),
  description: textOf('Description', 10, 1000),
  /** One QUERY_ATTACHMENT upload of yours (JPG / PNG / PDF). */
  attachmentFileKey: fileKey,
});
export type RaiseQueryInput = z.infer<typeof raiseQuerySchema>;

export const followUpSchema = z.strictObject({
  message: textOf('Message', 1, 1000),
  attachmentFileKey: fileKey,
});
export type FollowUpInput = z.infer<typeof followUpSchema>;
