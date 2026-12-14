import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';

/** Support tickets (Admin Panel §6.5 / DA30; Farmer App Module 15, F10). Shapes: frontend/src/api/support.api.ts. */
export const TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] as const;
export const REQUEST_TYPES = ['COMPLAINT', 'QUERY'] as const;
export const TICKET_ROUTES = ['OFFICER', 'CROP_EXPERT', 'CENTRAL'] as const;
/** Photos per ticket or reply. */
export const MAX_TICKET_PHOTOS = 3;

const day = z.iso.date('Use YYYY-MM-DD');

/** A comma-separated list of values, e.g. "OPEN,IN_PROGRESS". */
export function csvList<const T extends readonly [string, ...string[]]>(values: T) {
  return z
    .string()
    .trim()
    .max(200)
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values), `Use one or more of ${values.join(', ')}`).min(1, `Use one or more of ${values.join(', ')}`));
}
export const fromBeforeTo = (v: { from?: string; to?: string }) => !v.from || !v.to || v.from <= v.to;
export const fromBeforeToIssue = { message: 'From must be on or before to', path: ['to'] };
/** Trimmed text of min–max characters. */
export const textOf = (label: string, min: number, max: number) =>
  z.string(`${label} is required`).trim().min(min, `${label}: ${min}–${max} characters`).max(max, `${label}: ${min}–${max} characters`);
const fileKeys = z
  .array(z.string().trim().min(1).max(300))
  .max(MAX_TICKET_PHOTOS, `At most ${MAX_TICKET_PHOTOS} photos`)
  .refine((k) => new Set(k).size === k.length, 'Each photo may appear only once');
const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();

// ── Admin Panel ─────────────────────────────────────────────────────────────
const ticketFilters = {
  /** Comma list; default OPEN,IN_PROGRESS,RESOLVED (Repeated Complaints: all but CLOSED). */
  status: csvList(TICKET_STATUSES).optional(),
  requestType: z.enum(REQUEST_TYPES).optional(),
  /** A Complaint / Query Type (master value). */
  typeId: z.uuid().optional(),
  route: z.enum(TICKET_ROUTES).optional(),
  /** A user id, 'me' (the caller) or 'none' (unassigned). */
  assigneeId: z.union([z.uuid(), z.literal('me'), z.literal('none')]).optional(),
  /** The Officer the ticket was routed to. */
  officerId: z.uuid().optional(),
  repeated: booleanQuery.optional(),
  farmerId: z.uuid().optional(),
  /** Farmers in this location or anywhere inside it (any level). */
  locationId: z.uuid().optional(),
  /** Created on or after this IST date. */
  from: day.optional(),
  /** Created on or before this IST date. */
  to: day.optional(),
};
const ticketSort = ['createdAt', 'lastMessageAt'] as const;

/** Default order: newest ticket first (createdAt desc); sortBy=lastMessageAt sorts by the latest message. */
export const ticketsQuery = listQuerySchema(ticketSort, 'createdAt', ticketFilters).refine(fromBeforeTo, fromBeforeToIssue);
export type TicketsQuery = z.infer<typeof ticketsQuery>;

export const exportTicketsQuery = z
  .object({
    search: z
      .string()
      .trim()
      .max(100)
      .optional()
      .transform((v) => v || undefined),
    ...ticketFilters,
    sortBy: z.enum(ticketSort).default('createdAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    format: z.enum(['csv'], 'Only format=csv is available'),
  })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type ExportTicketsQuery = z.infer<typeof exportTicketsQuery>;

export const ticketMessageSchema = z.strictObject({
  body: textOf('Message', 2, 1000),
  /** Internal note: visible to the team only. */
  internal: z.boolean().default(false),
});
export type TicketMessageInput = z.infer<typeof ticketMessageSchema>;

export const assignTicketSchema = z.strictObject({
  /** null = unassign. */
  assigneeId: z.uuid('Choose a team member').nullable(),
  /** The ticket's updatedAt when it was opened: 409 when it changed since. */
  expectedUpdatedAt,
});
export type AssignTicketInput = z.infer<typeof assignTicketSchema>;

/** GET /support-tickets/assignees: with ticketId only users who can list AND open that ticket. */
export const assigneesQuery = z.object({ ticketId: z.uuid('Invalid ticket id').optional() });
export type AssigneesQuery = z.infer<typeof assigneesQuery>;

export const ticketStatusSchema = z
  .strictObject({
    status: z.enum(['IN_PROGRESS', 'RESOLVED', 'CLOSED'], 'Choose In progress, Resolved or Closed'),
    /** Required (10–500) for RESOLVED and CLOSED: stored as a team message the farmer sees. */
    note: z
      .string()
      .trim()
      .max(500, 'Note: at most 500 characters')
      .optional()
      .transform((v) => v || undefined),
    expectedUpdatedAt,
  })
  .superRefine((v, ctx) => {
    if ((v.status === 'RESOLVED' || v.status === 'CLOSED') && (!v.note || v.note.length < 10))
      ctx.addIssue({ code: 'custom', path: ['note'], message: 'Note: 10–500 characters (shown to the farmer)' });
  });
export type TicketStatusInput = z.infer<typeof ticketStatusSchema>;

export const typeRulesSchema = z.strictObject({
  rules: z
    .array(
      z.strictObject({
        typeId: z.uuid('Choose a Complaint or Query Type'),
        route: z.enum(TICKET_ROUTES),
        photoRequired: z.boolean(),
      }),
    )
    .min(1, 'Send at least one rule')
    .max(200, 'At most 200 rules')
    .refine((r) => new Set(r.map((x) => x.typeId)).size === r.length, 'Each type may appear only once'),
});
export type TypeRulesInput = z.infer<typeof typeRulesSchema>;

// ── Farmer app ──────────────────────────────────────────────────────────────
export const farmerTicketsQuery = z.object({
  /** One status or a comma list. */
  status: csvList(TICKET_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type FarmerTicketsQuery = z.infer<typeof farmerTicketsQuery>;

export const createTicketSchema = z.strictObject({
  requestType: z.enum(REQUEST_TYPES, 'Choose Complaint or Query'),
  /** An active value of complaint_type (COMPLAINT) or query_type (QUERY). */
  typeId: z.uuid('Choose a type'),
  subject: textOf('Subject', 5, 100),
  description: textOf('Description', 10, 1000),
  /** One of your live plantations (the crop of the problem). */
  plantationId: z.uuid('Choose one of your crops').nullable().optional(),
  /** 0–3 TICKET_PHOTO uploads of yours (at least 1 when the type needs a photo). */
  photoFileKeys: fileKeys.default([]),
  /** A TICKET_VOICE upload of yours, only while Settings → support.voiceNotes is on. */
  voiceFileKey: z.string().trim().min(1).max(300).nullable().optional(),
});
export type CreateTicketInput = z.infer<typeof createTicketSchema>;

export const farmerReplySchema = z.strictObject({
  message: textOf('Message', 2, 1000),
  photoFileKeys: fileKeys.default([]),
});
export type FarmerReplyInput = z.infer<typeof farmerReplySchema>;

export const reopenTicketSchema = z.strictObject({ message: textOf('Message', 2, 1000).optional() });
export type ReopenTicketInput = z.infer<typeof reopenTicketSchema>;
