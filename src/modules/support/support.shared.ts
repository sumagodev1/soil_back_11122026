import type { Prisma, TicketRequestType, TicketStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { NotFoundError } from '../../shared/errors/AppError';
import { registerFileAccess } from '../files/files.service';
import { fullName, people, personOf, villagePaths } from '../farmers/farmers.shared';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';

/**
 * Pieces shared by the support tickets of the Admin Panel and the Farmer app (step 15): numbers, constants, the
 * admin response shapes (frontend/src/api/support.api.ts), ticket files and their access rules.
 */
export const TICKET_ENTITY = 'support_ticket';
/** StoredFile refTypes: photos / voice note at creation → support_ticket (ticket id); reply photos → ticket_message. */
export const TICKET_FILE_REF = TICKET_ENTITY;
export const TICKET_MESSAGE_FILE_REF = 'ticket_message';

export const SupportAudit = {
  TICKET_CREATED: 'SUPPORT_TICKET_CREATED',
  MESSAGE_ADDED: 'SUPPORT_TICKET_MESSAGE_ADDED',
  REOPENED: 'SUPPORT_TICKET_REOPENED',
  ASSIGNED: 'SUPPORT_TICKET_ASSIGNED',
  STATUS_CHANGED: 'SUPPORT_TICKET_STATUS_CHANGED',
  EXPORTED: 'SUPPORT_TICKETS_EXPORTED',
  TYPE_RULES_UPDATED: 'SUPPORT_TYPE_RULES_UPDATED',
} as const;

export const TicketEvent = {
  CREATED: 'CREATED',
  ASSIGNED: 'ASSIGNED',
  UNASSIGNED: 'UNASSIGNED',
  STATUS_CHANGED: 'STATUS_CHANGED',
  REOPENED: 'REOPENED',
  AUTO_CLOSED: 'AUTO_CLOSED',
} as const;

/** The master list of each request type. */
export const TYPE_LIST: Record<TicketRequestType, string> = { COMPLAINT: 'complaint_type', QUERY: 'query_type' };
export const SUPPORT_TYPE_LISTS = Object.values(TYPE_LIST);
export const STATUS_LABEL: Record<TicketStatus, string> = {
  OPEN: 'Open',
  IN_PROGRESS: 'In progress',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};
/** Statuses that count against support.openTicketLimit and that a farmer can reply on. */
export const ACTIVE_STATUSES: TicketStatus[] = ['OPEN', 'IN_PROGRESS'];
/** Repeated complaint: the 3rd or later complaint of one Complaint Type by one farmer (within the look-back). */
export const REPEAT_THRESHOLD = 3;
export const NO_OFFICER_NOTE = 'No Officer selected – sent to central support';
export const STALE_TICKET = 'This ticket was changed by someone else. Reload it and try again.';

// ── Numbers ─────────────────────────────────────────────────────────────────
/**
 * The next number of a per-day sequence (IST date), inside the creating transaction (the counter row is locked
 * until it commits): SCT-TKT-YYYYMMDD-0001 (TKT) or QRY-YYYYMMDD-0001 (QRY). Grows past 9999.
 */
export async function nextDailyNumber(tx: Prisma.TransactionClient, scope: 'TKT' | 'QRY', now = new Date()) {
  const day = todayIst(now);
  const [row] = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO sct_daily_counters (scope, day, value) VALUES (${scope}, ${day}::date, 1)
    ON CONFLICT (scope, day) DO UPDATE SET value = sct_daily_counters.value + 1
    RETURNING value`;
  const seq = String(row!.value).padStart(4, '0');
  const ymd = day.replace(/-/g, '');
  return scope === 'TKT' ? `SCT-TKT-${ymd}-${seq}` : `QRY-${ymd}-${seq}`;
}

// ── Type rules ──────────────────────────────────────────────────────────────
/** The rule of a type; a type without one goes to central support without a photo. */
export async function ruleOf(db: Prisma.TransactionClient, typeId: string) {
  const r = await db.supportTypeRule.findUnique({ where: { typeId } });
  return { route: r?.route ?? ('CENTRAL' as const), photoRequired: r?.photoRequired ?? false };
}

/** Name of a master value (or crop) in a language: translations { mr, hi }, English = name. */
export const nameIn = (v: { name: string; translations: unknown }, lang: string | null | undefined) =>
  (lang && (v.translations as Record<string, string | undefined> | null)?.[lang]) || v.name;

/** Look-back start for repeated complaints relative to `at` (null = no limit, support.repeatedLookbackDays 0). */
export async function lookbackStart(at: Date) {
  const days = await getSetting<number>('support.repeatedLookbackDays');
  return days > 0 ? new Date(at.getTime() - days * 86_400_000) : null;
}

// ── Files ───────────────────────────────────────────────────────────────────
export interface TicketFile {
  key: string;
  purpose: string;
  name: string;
}
/** Attached files per record (oldest first). */
export async function filesOf(refType: string, refIds: string[]) {
  const out = new Map<string, TicketFile[]>();
  if (!refIds.length) return out;
  const files = await prisma.storedFile.findMany({
    where: { refType, refId: { in: refIds }, status: 'ATTACHED' },
    orderBy: [{ createdAt: 'asc' }, { key: 'asc' }],
    select: { key: true, refId: true, purpose: true, originalName: true },
  });
  for (const f of files) out.set(f.refId!, [...(out.get(f.refId!) ?? []), { key: f.key, purpose: f.purpose, name: f.originalName }]);
  return out;
}
export const keysOf = (files: TicketFile[] | undefined, purpose: string) =>
  (files ?? []).filter((f) => f.purpose === purpose).map((f) => f.key);

/**
 * Ticket photos / voice notes and reply photos open for the farmer's own user, Super Admin, the uploader
 * (filesService.canOpen) and support_tickets:view with scope ALL, or OWN when the farmer was created by the caller.
 */
async function mayOpenTicketFile(access: AccessContext, ticketId: string | undefined) {
  if (!ticketId) return false;
  const t = await prisma.supportTicket.findUnique({
    where: { id: ticketId },
    select: { farmer: { select: { userId: true, createdById: true, deletedAt: true } } },
  });
  if (!t) return false;
  if (t.farmer.userId && t.farmer.userId === access.userId) return true;
  if (t.farmer.deletedAt) return false;
  const scope = access.scopeOf('support_tickets:view');
  return scope === 'ALL' || (scope === 'OWN' && t.farmer.createdById === access.userId);
}
registerFileAccess(TICKET_FILE_REF, (access, refId) => mayOpenTicketFile(access, refId));
registerFileAccess(TICKET_MESSAGE_FILE_REF, async (access, refId) => {
  const m = await prisma.ticketMessage.findUnique({ where: { id: refId }, select: { ticketId: true, internal: true } });
  if (!m) return false;
  return mayOpenTicketFile(access, m.ticketId);
});

// ── Admin response shapes ───────────────────────────────────────────────────
export const ticketInclude = {
  type: { select: { id: true, name: true } },
  crop: { select: { id: true, name: true } },
  farmer: {
    select: { id: true, code: true, firstName: true, lastName: true, mobile: true, villageId: true, createdById: true, deletedAt: true },
  },
  officer: { select: { id: true, code: true, firstName: true, lastName: true } },
  _count: { select: { messages: true } },
} satisfies Prisma.SupportTicketInclude;
export type TicketRow = Prisma.SupportTicketGetPayload<{ include: typeof ticketInclude }>;

/** SupportTicket rows (lists, the Repeated Complaints queue, the farmer record's Support tab). */
export async function toTickets(rows: TicketRow[]) {
  const [paths, users] = await Promise.all([villagePaths(rows.map((r) => r.farmer.villageId)), people(rows.map((r) => r.assigneeId))]);
  return rows.map((t) => ({
    id: t.id,
    ticketNo: t.ticketNo,
    requestType: t.requestType,
    type: t.type,
    subject: t.subject,
    status: t.status,
    route: t.route,
    farmer: {
      id: t.farmer.id,
      code: t.farmer.code,
      name: fullName(t.farmer),
      mobile: t.farmer.mobile,
      villagePath: paths.get(t.farmer.villageId) ?? '',
    },
    officer: t.officer ? { id: t.officer.id, code: t.officer.code, name: fullName(t.officer) } : null,
    assignee: personOf(users, t.assigneeId),
    crop: t.crop,
    plantationId: t.plantationId,
    isRepeated: t.isRepeated,
    repeatCount: t.repeatCount,
    messageCount: t._count.messages,
    lastMessageAt: t.lastMessageAt,
    createdAt: t.createdAt,
    resolvedAt: t.resolvedAt,
    closedAt: t.closedAt,
  }));
}

/** SupportTicketDetail: the row plus description, files, plantation, earlier complaints, the full thread and history. */
export async function ticketDetail(id: string) {
  const t = await prisma.supportTicket.findUnique({
    where: { id },
    include: { ...ticketInclude, plantation: { select: { id: true, plantationDate: true, farm: { select: { name: true } } } } },
  });
  if (!t) throw new NotFoundError('Ticket');
  const since = t.isRepeated ? await lookbackStart(t.createdAt) : null;
  const [[row], messages, events, earlier, files] = await Promise.all([
    toTickets([t]),
    prisma.ticketMessage.findMany({ where: { ticketId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    prisma.ticketEvent.findMany({ where: { ticketId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    t.isRepeated
      ? prisma.supportTicket.findMany({
          where: {
            farmerId: t.farmerId,
            requestType: 'COMPLAINT',
            typeId: t.typeId,
            id: { not: t.id },
            createdAt: { lte: t.createdAt, ...(since ? { gte: since } : {}) },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true, ticketNo: true, status: true, createdAt: true },
        })
      : [],
    filesOf(TICKET_FILE_REF, [id]),
  ]);
  const [msgFiles, users] = await Promise.all([
    filesOf(
      TICKET_MESSAGE_FILE_REF,
      messages.map((m) => m.id),
    ),
    people([...messages.map((m) => m.authorId), ...events.flatMap((e) => [e.actorId, ...assigneeIdsOf(e)])]),
  ]);
  return {
    ...row!,
    description: t.description,
    photoKeys: keysOf(files.get(id), 'TICKET_PHOTO'),
    voiceKey: keysOf(files.get(id), 'TICKET_VOICE')[0] ?? null,
    plantation: t.plantation
      ? { id: t.plantation.id, farmName: t.plantation.farm.name, plantationDate: t.plantation.plantationDate.toISOString().slice(0, 10) }
      : null,
    earlierTickets: earlier,
    messages: messages.map((m) => messageDto(m, users, keysOf(msgFiles.get(m.id), 'TICKET_PHOTO'))),
    history: events.map((e) => ({
      id: e.id,
      event: e.event,
      from: assigneeEvent(e) ? (e.fromValue ? (users.get(e.fromValue)?.name ?? e.fromValue) : null) : e.fromValue,
      to: assigneeEvent(e) ? (e.toValue ? (users.get(e.toValue)?.name ?? e.toValue) : null) : e.toValue,
      by: personOf(users, e.actorId),
      note: e.note,
      at: e.createdAt,
    })),
    updatedAt: t.updatedAt,
  };
}
/** ASSIGNED / UNASSIGNED events store user ids in from / to; the history shows their names. */
const assigneeEvent = (e: { event: string }) => e.event === TicketEvent.ASSIGNED || e.event === TicketEvent.UNASSIGNED;
const assigneeIdsOf = (e: { event: string; fromValue: string | null; toValue: string | null }) =>
  assigneeEvent(e) ? [e.fromValue, e.toValue] : [];

export function messageDto(
  m: { id: string; authorKind: string; authorId: string | null; body: string; internal: boolean; createdAt: Date },
  users: Map<string, { id: string; name: string }>,
  photoKeys: string[] = [],
) {
  return {
    id: m.id,
    authorKind: m.authorKind,
    author: personOf(users, m.authorId),
    body: m.body,
    internal: m.internal,
    photoKeys,
    createdAt: m.createdAt,
  };
}

/** Locks the ticket row for the rest of the transaction and returns it. */
export async function lockTicket(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_support_tickets WHERE id = ${id}::uuid FOR UPDATE`;
  const t = await tx.supportTicket.findUnique({ where: { id } });
  if (!t) throw new NotFoundError('Ticket');
  return t;
}

// ── Notifications ───────────────────────────────────────────────────────────
/** The user id when it is an active, live user. */
export async function activeUser(db: Prisma.TransactionClient, userId: string | null | undefined) {
  if (!userId) return null;
  const u = await db.user.findFirst({ where: { id: userId, isActive: true, deletedAt: null }, select: { id: true } });
  return u?.id ?? null;
}
