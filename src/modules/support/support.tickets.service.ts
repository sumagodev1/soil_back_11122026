import type { Prisma, TicketStatus } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { csvRow } from '../../utils/csv';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { findLive, istDayStart, nextDay, people } from '../farmers/farmers.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { selfAndDescendants, todayIst } from '../profiles/profiles.shared';
import { farmerUser } from '../schedules/schedules.shared';
import { ticketOpeners } from './support.recipients';
import {
  ACTIVE_STATUSES,
  lockTicket,
  messageDto,
  STALE_TICKET,
  STATUS_LABEL,
  SupportAudit,
  TICKET_ENTITY,
  ticketDetail,
  TicketEvent,
  ticketInclude,
  toTickets,
} from './support.shared';
import type { AssignTicketInput, ExportTicketsQuery, TicketMessageInput, TicketsQuery, TicketStatusInput } from './support.validator';

/**
 * Support Tickets and Repeated Complaints (Admin Panel §6.5, DA30): list with filters, counts, CSV export,
 * detail with the full thread (internal notes included) and history, replies / internal notes, assignment and
 * status changes; the farmer record's Support tab. OWN scope = farmers the caller created.
 */
export const MAX_EXPORT_ROWS = 10_000;
const DEFAULT_STATUSES: TicketStatus[] = ['OPEN', 'IN_PROGRESS', 'RESOLVED'];
const REPEATED_STATUSES: TicketStatus[] = ['OPEN', 'IN_PROGRESS', 'RESOLVED'];
/** Allowed status moves (CLOSED is final). */
const NEXT: Record<TicketStatus, TicketStatus[]> = {
  OPEN: ['IN_PROGRESS', 'RESOLVED', 'CLOSED'],
  IN_PROGRESS: ['RESOLVED', 'CLOSED'],
  RESOLVED: ['IN_PROGRESS', 'CLOSED'],
  CLOSED: [],
};

type Filters = Omit<TicketsQuery, 'page' | 'limit' | 'sortBy' | 'sortOrder'>;

async function listWhere(
  access: AccessContext,
  q: Filters,
  key: string,
  extra: { repeatedOnly?: boolean } = {},
): Promise<Prisma.SupportTicketWhereInput> {
  const own = ownershipFilter(access, key);
  const farmer: Prisma.FarmerProfileWhereInput = { deletedAt: null, ...(own.createdById ? { createdById: own.createdById } : {}) };
  if (q.locationId) farmer.villageId = { in: await selfAndDescendants(q.locationId) };
  const where: Prisma.SupportTicketWhereInput = {
    farmer,
    status: { in: q.status ?? (extra.repeatedOnly ? REPEATED_STATUSES : DEFAULT_STATUSES) },
    ...(q.requestType ? { requestType: q.requestType } : {}),
    ...(q.typeId ? { typeId: q.typeId } : {}),
    ...(q.route ? { route: q.route } : {}),
    ...(q.officerId ? { officerId: q.officerId } : {}),
    ...(q.farmerId ? { farmerId: q.farmerId } : {}),
    ...(extra.repeatedOnly ? { isRepeated: true } : q.repeated !== undefined ? { isRepeated: q.repeated } : {}),
    ...(q.from || q.to
      ? { createdAt: { ...(q.from ? { gte: istDayStart(q.from) } : {}), ...(q.to ? { lt: istDayStart(nextDay(q.to)) } : {}) } }
      : {}),
  };
  if (q.assigneeId) where.assigneeId = q.assigneeId === 'none' ? null : q.assigneeId === 'me' ? access.userId : q.assigneeId;
  if (q.search) {
    const s = q.search;
    where.OR = [
      { ticketNo: { contains: s, mode: 'insensitive' } },
      { subject: { contains: s, mode: 'insensitive' } },
      { farmer: { firstName: { contains: s, mode: 'insensitive' } } },
      { farmer: { lastName: { contains: s, mode: 'insensitive' } } },
      { farmer: { mobile: { contains: s } } },
      { farmer: { code: { contains: s, mode: 'insensitive' } } },
    ];
  }
  return where;
}

const orderBy = (sortBy: TicketsQuery['sortBy'], sortOrder: 'asc' | 'desc'): Prisma.SupportTicketOrderByWithRelationInput[] => [
  { [sortBy]: sortOrder },
  { createdAt: sortOrder },
  { id: 'desc' },
];

/**
 * The ticket for an admin view or action: 404 when missing or the farmer is deleted; OWN scope checked on every
 * key. Actions pass their action key AND support_tickets:view, so nobody changes a ticket they cannot open (403,
 * as on GET /:id).
 */
async function findTicket(access: AccessContext, id: string, keys: string | string[]) {
  const t = await prisma.supportTicket.findUnique({
    where: { id },
    select: { id: true, farmer: { select: { createdById: true, deletedAt: true } } },
  });
  if (!t || t.farmer.deletedAt) throw new NotFoundError('Ticket');
  for (const key of ([] as string[]).concat(keys)) assertOwnership(access, key, t.farmer.createdById);
  return t;
}

const VIEW = 'support_tickets:view';
const NOT_ASSIGNABLE = 'This person cannot open this ticket';

const stale = (cur: { updatedAt: Date }, expected?: string) => !!expected && cur.updatedAt.getTime() !== new Date(expected).getTime();

export const ticketsService = {
  async list(access: AccessContext, q: TicketsQuery, opts: { repeatedOnly?: boolean } = {}) {
    const where = await listWhere(access, q, 'support_tickets:list', opts);
    const [rows, total] = await Promise.all([
      prisma.supportTicket.findMany({
        where,
        include: ticketInclude,
        orderBy: orderBy(q.sortBy, q.sortOrder),
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.supportTicket.count({ where }),
    ]);
    return paginated(await toTickets(rows), total, q.page, q.limit);
  },

  /**
   * Count chips over the caller's scope: open, inProgress, resolved; repeatedOpen = repeated complaints still
   * OPEN or IN_PROGRESS; unassigned = OPEN or IN_PROGRESS without an assignee.
   */
  async counts(access: AccessContext) {
    const own = ownershipFilter(access, 'support_tickets:list');
    const base: Prisma.SupportTicketWhereInput = {
      farmer: { deletedAt: null, ...(own.createdById ? { createdById: own.createdById } : {}) },
    };
    const [byStatus, repeatedOpen, unassigned] = await Promise.all([
      prisma.supportTicket.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
      prisma.supportTicket.count({ where: { ...base, isRepeated: true, status: { in: ACTIVE_STATUSES } } }),
      prisma.supportTicket.count({ where: { ...base, assigneeId: null, status: { in: ACTIVE_STATUSES } } }),
    ]);
    const n = (s: TicketStatus) => byStatus.find((x) => x.status === s)?._count._all ?? 0;
    return { open: n('OPEN'), inProgress: n('IN_PROGRESS'), resolved: n('RESOLVED'), repeatedOpen, unassigned };
  },

  /** CSV with the list filters (≤ 10 000 rows), OWN scope of support_tickets:export. */
  async exportCsv(access: AccessContext, q: ExportTicketsQuery, res: Response, client: ClientInfo) {
    const where = await listWhere(access, q, 'support_tickets:export');
    const rows = await prisma.supportTicket.findMany({
      where,
      include: ticketInclude,
      orderBy: orderBy(q.sortBy, q.sortOrder),
      take: MAX_EXPORT_ROWS,
    });
    const items = await toTickets(rows);
    let out =
      '﻿' +
      csvRow([
        'Ticket No',
        'Created',
        'Request type',
        'Type',
        'Subject',
        'Status',
        'Route',
        'Farmer ID',
        'Farmer',
        'Mobile',
        'Village',
        'Officer',
        'Assignee',
        'Crop',
        'Repeated',
        'Repeat count',
        'Messages',
        'Last update',
        'Resolved at',
        'Closed at',
      ]);
    for (const t of items) {
      out += csvRow([
        t.ticketNo,
        t.createdAt.toISOString(),
        t.requestType === 'COMPLAINT' ? 'Complaint' : 'Query',
        t.type.name,
        t.subject,
        STATUS_LABEL[t.status],
        t.route,
        t.farmer.code,
        t.farmer.name,
        t.farmer.mobile,
        t.farmer.villagePath,
        t.officer ? `${t.officer.code} ${t.officer.name}` : '',
        t.assignee?.name ?? '',
        t.crop?.name ?? '',
        t.isRepeated ? 'Yes' : 'No',
        t.repeatCount ?? '',
        t.messageCount,
        t.lastMessageAt.toISOString(),
        t.resolvedAt ? t.resolvedAt.toISOString() : '',
        t.closedAt ? t.closedAt.toISOString() : '',
      ]);
    }
    const { format: _format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: SupportAudit.EXPORTED,
      entityType: TICKET_ENTITY,
      newValues: { count: items.length, filters },
      client,
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="support-tickets-${todayIst().replace(/-/g, '')}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(out);
  },

  /**
   * Active admin users who may be assigned, with their assigned tickets that are not CLOSED. With `ticketId`
   * (the caller needs edit + view on it): users who can list AND open that ticket — support_tickets:list and
   * :view, each with scope ALL or OWN and they created the farmer — plus Super Admins. Without it (list
   * filters): holders of both with scope ALL, plus Super Admins, plus anyone assigned a ticket that is not CLOSED
   * and within the caller's support_tickets:edit scope.
   */
  async assignees(access: AccessContext, ticketId?: string) {
    const ownerId = ticketId ? (await findTicket(access, ticketId, ['support_tickets:edit', VIEW])).farmer.createdById : null;
    let ids = await ticketOpeners(prisma, ownerId);
    if (!ticketId) {
      // The list filter also offers whoever holds an open ticket the caller can see (e.g. an OWN-scope assignee).
      const own = ownershipFilter(access, 'support_tickets:edit');
      const held = await prisma.supportTicket.findMany({
        where: {
          assigneeId: { not: null },
          status: { not: 'CLOSED' },
          farmer: { deletedAt: null, ...(own.createdById ? { createdById: own.createdById } : {}) },
        },
        distinct: ['assigneeId'],
        select: { assigneeId: true },
      });
      ids = [...new Set([...ids, ...held.map((h) => h.assigneeId!)])];
    }
    if (!ids.length) return [];
    const [users, load] = await Promise.all([
      prisma.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, username: true, firstName: true, lastName: true, email: true },
      }),
      prisma.supportTicket.groupBy({
        by: ['assigneeId'],
        where: { assigneeId: { in: ids }, status: { not: 'CLOSED' } },
        _count: { _all: true },
      }),
    ]);
    return users
      .map((u) => ({
        id: u.id,
        name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username,
        email: u.email,
        openTickets: load.find((l) => l.assigneeId === u.id)?._count._all ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
  },

  async get(access: AccessContext, id: string) {
    await findTicket(access, id, VIEW);
    return ticketDetail(id);
  },

  /**
   * Reply (to the farmer) or internal note. CLOSED: 409; a reply on a RESOLVED ticket: 409 (move it back to In
   * progress first; internal notes are allowed). A reply on an OPEN ticket moves it to IN_PROGRESS and notifies
   * the farmer (TICKET_RESPONDED). Internal notes never change the ticket's last message time.
   */
  async addMessage(access: AccessContext, id: string, input: TicketMessageInput, client: ClientInfo) {
    await findTicket(access, id, ['support_tickets:create', VIEW]);
    const m = await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const t = await lockTicket(tx, id);
        if (t.status === 'CLOSED') throw new ConflictError('This ticket is closed.');
        if (t.status === 'RESOLVED' && !input.internal) throw new ConflictError('Move the ticket back to In Progress to reply.');
        const now = new Date();
        const msg = await tx.ticketMessage.create({
          data: { ticketId: id, authorKind: 'ADMIN', authorId: access.userId, body: input.body, internal: input.internal, createdAt: now },
        });
        if (!input.internal) {
          const moved = t.status === 'OPEN';
          await tx.supportTicket.update({ where: { id }, data: { lastMessageAt: now, ...(moved ? { status: 'IN_PROGRESS' } : {}) } });
          if (moved)
            await tx.ticketEvent.create({
              data: {
                ticketId: id,
                event: TicketEvent.STATUS_CHANGED,
                fromValue: 'OPEN',
                toValue: 'IN_PROGRESS',
                actorId: access.userId,
                note: 'Replied to the farmer',
                createdAt: now,
              },
            });
          const farmerUserId = await farmerUser(tx, t.farmerId);
          if (farmerUserId)
            await notify(
              {
                template: 'TICKET_RESPONDED',
                userIds: [farmerUserId],
                vars: { ticketNo: t.ticketNo },
                deepLink: { screen: 'TICKET_DETAILS', params: { ticketId: id } },
              },
              tx,
            );
        }
        await auditService.log(
          {
            actorId: access.userId,
            action: SupportAudit.MESSAGE_ADDED,
            entityType: TICKET_ENTITY,
            entityId: id,
            newValues: { messageId: msg.id, authorKind: 'ADMIN', internal: input.internal, ticketNo: t.ticketNo },
            client,
          },
          tx,
        );
        return msg;
      }),
    );
    return messageDto(m, await people([m.authorId]));
  },

  /**
   * Assign (or unassign with null). The assignee must be able to list AND open this ticket (the assignees rule
   * with ticketId; else 422 body.assigneeId). CLOSED: 409; stale expectedUpdatedAt: 409. The new assignee is
   * notified (TICKET_ASSIGNED_ADMIN) unless they assigned themselves. Assigning the current assignee again
   * changes nothing.
   */
  async assign(access: AccessContext, id: string, input: AssignTicketInput, client: ClientInfo) {
    const { farmer } = await findTicket(access, id, ['support_tickets:edit', VIEW]);
    if (input.assigneeId && !(await ticketOpeners(prisma, farmer.createdById)).includes(input.assigneeId))
      throw new ValidationError([{ field: 'body.assigneeId', message: NOT_ASSIGNABLE }]);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const t = await lockTicket(tx, id);
        if (t.status === 'CLOSED') throw new ConflictError('This ticket is closed.');
        if (stale(t, input.expectedUpdatedAt)) throw new ConflictError(STALE_TICKET);
        if (t.assigneeId === input.assigneeId) return;
        await tx.supportTicket.update({ where: { id }, data: { assigneeId: input.assigneeId } });
        await tx.ticketEvent.create({
          data: {
            ticketId: id,
            event: input.assigneeId ? TicketEvent.ASSIGNED : TicketEvent.UNASSIGNED,
            fromValue: t.assigneeId,
            toValue: input.assigneeId,
            actorId: access.userId,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: SupportAudit.ASSIGNED,
            entityType: TICKET_ENTITY,
            entityId: id,
            oldValues: { assigneeId: t.assigneeId },
            newValues: { assigneeId: input.assigneeId, ticketNo: t.ticketNo },
            client,
          },
          tx,
        );
        if (input.assigneeId && input.assigneeId !== access.userId) {
          // Re-checked inside the transaction: only someone who can still open the ticket is told about it.
          const to = input.assigneeId;
          if ((await ticketOpeners(tx, farmer.createdById)).includes(to))
            await notify(
              {
                template: 'TICKET_ASSIGNED_ADMIN',
                userIds: [to],
                vars: { ticketNo: t.ticketNo, subject: t.subject },
                deepLink: { screen: 'SUPPORT_TICKET', params: { ticketId: id } },
              },
              tx,
            );
        }
      }),
    );
    return ticketDetail(id);
  },

  /**
   * Status change: OPEN / IN_PROGRESS → IN_PROGRESS / RESOLVED / CLOSED; RESOLVED → IN_PROGRESS / CLOSED; CLOSED
   * is final (409 otherwise). RESOLVED and CLOSED need a note (10–500), stored as a team message the farmer sees;
   * an In progress note is kept in the history only. RESOLVED notifies the farmer (TICKET_RESOLVED).
   */
  async setStatus(access: AccessContext, id: string, input: TicketStatusInput, client: ClientInfo) {
    await findTicket(access, id, ['support_tickets:edit', VIEW]);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const t = await lockTicket(tx, id);
        if (stale(t, input.expectedUpdatedAt)) throw new ConflictError(STALE_TICKET);
        const to = input.status;
        if (!NEXT[t.status].includes(to))
          throw new ConflictError(`A ticket that is ${STATUS_LABEL[t.status]} cannot be moved to ${STATUS_LABEL[to]}.`);
        const now = new Date();
        const toFarmer = to === 'RESOLVED' || to === 'CLOSED';
        await tx.supportTicket.update({
          where: { id },
          data: {
            status: to,
            ...(to === 'RESOLVED' ? { resolvedAt: now } : {}),
            ...(to === 'IN_PROGRESS' ? { resolvedAt: null } : {}),
            ...(to === 'CLOSED' ? { closedAt: now, closedById: access.userId, closeReason: input.note ?? null } : {}),
            ...(toFarmer ? { lastMessageAt: now } : {}),
          },
        });
        const msg = toFarmer
          ? await tx.ticketMessage.create({
              data: { ticketId: id, authorKind: 'ADMIN', authorId: access.userId, body: input.note!, internal: false, createdAt: now },
            })
          : null;
        await tx.ticketEvent.create({
          data: {
            ticketId: id,
            event: TicketEvent.STATUS_CHANGED,
            fromValue: t.status,
            toValue: to,
            actorId: access.userId,
            note: input.note ?? null,
            createdAt: now,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: SupportAudit.STATUS_CHANGED,
            entityType: TICKET_ENTITY,
            entityId: id,
            oldValues: { status: t.status },
            newValues: { status: to, note: input.note ?? null, messageId: msg?.id ?? null, ticketNo: t.ticketNo },
            client,
          },
          tx,
        );
        if (to === 'RESOLVED') {
          const farmerUserId = await farmerUser(tx, t.farmerId);
          if (farmerUserId)
            await notify(
              {
                template: 'TICKET_RESOLVED',
                userIds: [farmerUserId],
                vars: { ticketNo: t.ticketNo },
                deepLink: { screen: 'TICKET_DETAILS', params: { ticketId: id } },
              },
              tx,
            );
        }
      }),
    );
    return ticketDetail(id);
  },

  /** Farmer record → Support tab (farmers:view + OWN, and support_tickets:list + OWN): every status, newest first. */
  async farmerTickets(access: AccessContext, farmerId: string) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:view', f.createdById);
    assertOwnership(access, 'support_tickets:list', f.createdById);
    const rows = await prisma.supportTicket.findMany({
      where: { farmerId },
      include: ticketInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return toTickets(rows);
  },
};
