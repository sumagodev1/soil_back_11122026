import type { Prisma, TicketStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import type { OwnFarmer } from '../farmer-app/farmer-app.service';
import { fullName } from '../farmers/farmers.shared';
import { filesService } from '../files/files.service';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { farmerUser, inLang } from '../schedules/schedules.shared';
import { getSetting } from '../settings/settings.service';
import { ticketOpeners } from './support.recipients';
import {
  ACTIVE_STATUSES,
  activeUser,
  filesOf,
  keysOf,
  lockTicket,
  lookbackStart,
  nameIn,
  NO_OFFICER_NOTE,
  nextDailyNumber,
  REPEAT_THRESHOLD,
  ruleOf,
  SupportAudit,
  TICKET_ENTITY,
  TICKET_FILE_REF,
  TICKET_MESSAGE_FILE_REF,
  TicketEvent,
  TYPE_LIST,
} from './support.shared';
import type { CreateTicketInput, FarmerReplyInput, FarmerTicketsQuery, ReopenTicketInput } from './support.validator';

/**
 * The Farmer app's Help & Support (Farmer App Module 15, F10; Development Plan Step 2.15). Role-based like the
 * other farmer-app APIs (FARMER role, own live ACTIVE profile, login on). The farmer never sees the repeated flag,
 * the assignee, the route, the Officer or internal notes; team messages show as TEAM without names.
 */
/**
 * "Updated" in the farmer's ticket list: the latest farmer-visible change — the last non-internal message (the
 * farmer's, a team reply, the resolve / close note) or a status change (In progress, Resolved, Closed, reopen,
 * auto-close). The row's updated_at is not used: it also moves on admin-only changes (assignment), which the
 * farmer must not see as an update. Internal notes and assignment never change it.
 */
const FARMER_VISIBLE_EVENTS: string[] = [TicketEvent.STATUS_CHANGED, TicketEvent.REOPENED, TicketEvent.AUTO_CLOSED];
function farmerUpdatedAt(t: { lastMessageAt: Date; closedAt: Date | null; events: { createdAt: Date }[] }) {
  const times = [t.lastMessageAt, t.closedAt, t.events[0]?.createdAt].filter((d): d is Date => !!d);
  return new Date(Math.max(...times.map((d) => d.getTime())));
}
const dmy = (d: Date) => {
  const iso = d.toISOString().slice(0, 10);
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
};
const fail = (issues: (ErrorDetail | null)[]) => {
  const list = issues.filter((x): x is ErrorDetail => !!x);
  if (list.length) throw new ValidationError(list);
};

async function ownTicket(me: OwnFarmer, id: string) {
  const t = await prisma.supportTicket.findFirst({ where: { id, farmerId: me.id } });
  if (!t) throw new NotFoundError('Ticket');
  return t;
}

/**
 * Can the farmer still reopen a RESOLVED ticket (within support.reopenDays of resolving)? Settings are read
 * before any transaction: a read on the shared client inside one can wait on the transaction's own connection.
 */
function reopenable(t: { status: TicketStatus; resolvedAt: Date | null }, reopenDays: number, now = new Date()) {
  if (t.status !== 'RESOLVED' || !t.resolvedAt) return false;
  return t.resolvedAt.getTime() >= now.getTime() - reopenDays * 86_400_000;
}

/**
 * The assignee hears about a farmer reply / reopen in the Admin Panel inbox — only while they can still list AND
 * open the ticket (an assignee whose role or scope was changed since, or who was deactivated, is skipped).
 */
async function notifyAssignee(tx: Prisma.TransactionClient, t: { id: string; ticketNo: string; assigneeId: string | null }, me: OwnFarmer) {
  if (!t.assigneeId) return 0;
  const f = await tx.farmerProfile.findUniqueOrThrow({ where: { id: me.id }, select: { createdById: true } });
  const userId = t.assigneeId;
  if (!(await ticketOpeners(tx, f.createdById)).includes(userId)) return 0;
  return notify(
    {
      template: 'TICKET_FARMER_REPLIED_ADMIN',
      userIds: [userId],
      vars: { ticketNo: t.ticketNo, farmerName: fullName(me) },
      deepLink: { screen: 'SUPPORT_TICKET', params: { ticketId: t.id } },
    },
    tx,
  );
}

export const farmerSupportService = {
  /** Lists for the New Ticket form, in the farmer's language (English fallback). */
  async options(me: OwnFarmer) {
    const [types, plantations, voiceNotes, voiceMaxSeconds, openTicketLimit] = await Promise.all([
      prisma.masterValue.findMany({
        where: { type: { in: Object.values(TYPE_LIST) }, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, type: true, translations: true, supportTypeRule: true },
      }),
      prisma.plantation.findMany({
        where: { farmerId: me.id, deletedAt: null, status: 'ACTIVE', farm: { deletedAt: null } },
        orderBy: [{ plantationDate: 'desc' }, { createdAt: 'desc' }],
        select: {
          id: true,
          plantationDate: true,
          crop: { select: { name: true, translations: true } },
          farm: { select: { name: true } },
        },
      }),
      getSetting<boolean>('support.voiceNotes'),
      getSetting<number>('support.voiceMaxSeconds'),
      getSetting<number>('support.openTicketLimit'),
    ]);
    const item = (t: (typeof types)[number]) => ({
      id: t.id,
      name: nameIn(t, me.language),
      photoRequired: t.supportTypeRule?.photoRequired ?? false,
    });
    return {
      complaintTypes: types.filter((t) => t.type === TYPE_LIST.COMPLAINT).map(item),
      queryTypes: types
        .filter((t) => t.type === TYPE_LIST.QUERY)
        .map((t) => {
          const i = item(t);
          return { ...i, showsCrop: t.supportTypeRule?.route === 'CROP_EXPERT' || i.photoRequired };
        }),
      plantations: plantations.map((p) => ({
        id: p.id,
        label: `${nameIn(p.crop, me.language)} · ${p.farm.name} (${dmy(p.plantationDate)})`,
      })),
      // The app enforces the length while recording; the server stores the upload and cannot measure its duration.
      voiceNotes: { enabled: voiceNotes, maxSeconds: voiceMaxSeconds },
      openTicketLimit,
    };
  },

  /** Published FAQs (knowledge centre) in the farmer's language and the helpline. */
  async faqs(me: OwnFarmer) {
    const [rows, number, hours] = await Promise.all([
      prisma.contentItem.findMany({
        where: { kind: 'FAQ', isLive: true },
        orderBy: [{ isPinned: 'desc' }, { sequence: 'asc' }, { publishedAt: 'desc' }, { id: 'asc' }],
        select: { id: true, liveSnapshot: true },
      }),
      getSetting<string>('support.helplineNumber'),
      getSetting<string>('support.helplineHours'),
    ]);
    const faqs = rows
      .map((r) => {
        const s = (r.liveSnapshot ?? {}) as { title?: unknown; body?: unknown };
        return { id: r.id, question: inLang(s.title, me.language), answer: inLang(s.body, me.language) };
      })
      .filter((f) => f.question);
    return { faqs, helpline: { number, hours } };
  },

  async list(me: OwnFarmer, q: FarmerTicketsQuery) {
    const where: Prisma.SupportTicketWhereInput = { farmerId: me.id, ...(q.status?.length ? { status: { in: q.status } } : {}) };
    const [rows, total] = await Promise.all([
      prisma.supportTicket.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: {
          id: true,
          ticketNo: true,
          requestType: true,
          subject: true,
          status: true,
          lastMessageAt: true,
          closedAt: true,
          type: { select: { id: true, name: true, translations: true } },
          events: {
            where: { event: { in: FARMER_VISIBLE_EVENTS } },
            orderBy: [{ createdAt: 'desc' }],
            take: 1,
            select: { createdAt: true },
          },
        },
      }),
      prisma.supportTicket.count({ where }),
    ]);
    return paginated(
      rows.map((t) => ({
        ticketId: t.id,
        ticketNo: t.ticketNo,
        requestType: t.requestType,
        type: { id: t.type.id, name: nameIn(t.type, me.language) },
        subject: t.subject,
        status: t.status,
        updatedAt: farmerUpdatedAt(t),
      })),
      total,
      q.page,
      q.limit,
    );
  },

  /**
   * F10.3: raises a ticket in one transaction (the farmer row is locked, so the open-ticket limit and the
   * repeated count hold under concurrent requests). Routing: the type rule; OFFICER without a live ACTIVE Officer
   * goes to central support. COMPLAINT n ≥ 3 of one type (within the look-back) → repeated.
   */
  async create(access: AccessContext, me: OwnFarmer, input: CreateTicketInput, client: ClientInfo) {
    const [type, plantation, voiceOn] = await Promise.all([
      prisma.masterValue.findUnique({ where: { id: input.typeId }, select: { id: true, name: true, type: true, isActive: true } }),
      input.plantationId
        ? prisma.plantation.findFirst({
            where: { id: input.plantationId, farmerId: me.id, deletedAt: null },
            select: { id: true, cropId: true },
          })
        : null,
      getSetting<boolean>('support.voiceNotes'),
    ]);
    const typeOk = !!type && type.isActive && type.type === TYPE_LIST[input.requestType];
    const rule = typeOk ? await ruleOf(prisma, input.typeId) : null;
    fail([
      typeOk
        ? null
        : {
            field: 'body.typeId',
            message: input.requestType === 'COMPLAINT' ? 'Choose a complaint type from the list' : 'Choose a query type from the list',
          },
      input.plantationId && !plantation ? { field: 'body.plantationId', message: 'Choose one of your crops' } : null,
      rule?.photoRequired && !input.photoFileKeys.length
        ? { field: 'body.photoFileKeys', message: 'Add at least one photo of the crop problem.' }
        : null,
      input.voiceFileKey && !voiceOn ? { field: 'body.voiceFileKey', message: 'Voice notes are not available' } : null,
    ]);

    const [limit, since] = await Promise.all([getSetting<number>('support.openTicketLimit'), lookbackStart(new Date())]);
    const created = await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${me.id}::uuid FOR UPDATE`;
        const open = await tx.supportTicket.count({ where: { farmerId: me.id, status: { in: ACTIVE_STATUSES } } });
        if (open >= limit)
          throw new ConflictError(`You already have ${open} open tickets. Please wait for a response before raising a new one.`);
        const farmer = await tx.farmerProfile.findUniqueOrThrow({
          where: { id: me.id },
          select: { officerId: true, firstName: true, lastName: true, createdById: true },
        });
        const now = new Date();
        let route = rule!.route;
        let officerId: string | null = null;
        let note: string | null = null;
        if (route === 'OFFICER') {
          const officer = farmer.officerId
            ? await tx.officerProfile.findFirst({
                where: { id: farmer.officerId, deletedAt: null, status: 'ACTIVE' },
                select: { id: true, userId: true },
              })
            : null;
          if (officer) officerId = officer.id;
          else {
            route = 'CENTRAL';
            note = NO_OFFICER_NOTE;
          }
        }
        let repeatCount: number | null = null;
        let earlier: string[] = [];
        if (input.requestType === 'COMPLAINT') {
          const prev = await tx.supportTicket.findMany({
            where: { farmerId: me.id, requestType: 'COMPLAINT', typeId: input.typeId, ...(since ? { createdAt: { gte: since } } : {}) },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { ticketNo: true },
          });
          if (prev.length + 1 >= REPEAT_THRESHOLD) {
            repeatCount = prev.length + 1;
            earlier = prev.map((p) => p.ticketNo);
          }
        }
        const ticketNo = await nextDailyNumber(tx, 'TKT', now);
        const t = await tx.supportTicket.create({
          data: {
            ticketNo,
            farmerId: me.id,
            requestType: input.requestType,
            typeId: input.typeId,
            subject: input.subject,
            description: input.description,
            plantationId: plantation?.id ?? null,
            cropId: plantation?.cropId ?? null,
            route,
            officerId,
            isRepeated: repeatCount !== null,
            repeatCount,
            lastMessageAt: now,
            createdById: access.userId,
          },
        });
        const ref = { type: TICKET_FILE_REF, id: t.id };
        await filesService.attach(access, input.photoFileKeys, ['TICKET_PHOTO'], ref, tx);
        if (input.voiceFileKey) await filesService.attach(access, [input.voiceFileKey], ['TICKET_VOICE'], ref, tx);
        await tx.ticketEvent.create({ data: { ticketId: t.id, event: TicketEvent.CREATED, toValue: route, actorId: access.userId, note } });
        await auditService.log(
          {
            actorId: access.userId,
            action: SupportAudit.TICKET_CREATED,
            entityType: TICKET_ENTITY,
            entityId: t.id,
            newValues: {
              ticketNo,
              farmerId: me.id,
              requestType: input.requestType,
              typeId: input.typeId,
              route,
              officerId,
              isRepeated: t.isRepeated,
              repeatCount,
              photos: input.photoFileKeys.length,
              voiceNote: !!input.voiceFileKey,
            },
            client,
          },
          tx,
        );
        // Notifications (pushes leave after the commit).
        const farmerName = fullName(farmer);
        const own = await farmerUser(tx, me.id);
        const ticketLink = { screen: 'TICKET_DETAILS', params: { ticketId: t.id } };
        if (own) await notify({ template: 'TICKET_CREATED', userIds: [own], vars: { ticketNo }, deepLink: ticketLink }, tx);
        if (officerId) {
          const o = await tx.officerProfile.findUnique({ where: { id: officerId }, select: { userId: true } });
          const officerUserId = await activeUser(tx, o?.userId);
          if (officerUserId)
            await notify(
              {
                template: 'TICKET_ROUTED_OFFICER',
                userIds: [officerUserId],
                vars: { farmerName, ticketNo, type: type!.name },
                deepLink: { screen: 'FARMER_DETAILS', params: { farmerId: me.id } },
              },
              tx,
            );
        }
        if (repeatCount !== null) {
          // Only admins who can list AND open this ticket (the alert deep-links to it).
          const admins = await ticketOpeners(tx, farmer.createdById);
          await notify(
            {
              template: 'REPEATED_COMPLAINT_ADMIN',
              userIds: admins,
              vars: { farmerName, type: type!.name, count: String(repeatCount), ticketNo, earlierTickets: earlier.join(', ') },
              deepLink: { screen: 'SUPPORT_TICKET', params: { ticketId: t.id } },
            },
            tx,
          );
        }
        return t;
      }),
    );
    return { ticketId: created.id, ticketNo: created.ticketNo, status: created.status };
  },

  /** F10.4: the ticket and its conversation (internal notes left out; team members are not named). */
  async get(me: OwnFarmer, id: string) {
    const t = await prisma.supportTicket.findFirst({
      where: { id, farmerId: me.id },
      include: {
        type: { select: { id: true, name: true, translations: true } },
        crop: { select: { id: true, name: true, translations: true } },
        messages: { where: { internal: false }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!t) throw new NotFoundError('Ticket');
    const [files, msgFiles, reopenDays] = await Promise.all([
      filesOf(TICKET_FILE_REF, [t.id]),
      filesOf(
        TICKET_MESSAGE_FILE_REF,
        t.messages.map((m) => m.id),
      ),
      getSetting<number>('support.reopenDays'),
    ]);
    return {
      ticketId: t.id,
      ticketNo: t.ticketNo,
      requestType: t.requestType,
      type: { id: t.type.id, name: nameIn(t.type, me.language) },
      crop: t.crop ? { id: t.crop.id, name: nameIn(t.crop, me.language) } : null,
      subject: t.subject,
      description: t.description,
      status: t.status,
      createdAt: t.createdAt,
      photoKeys: keysOf(files.get(t.id), 'TICKET_PHOTO'),
      voiceKey: keysOf(files.get(t.id), 'TICKET_VOICE')[0] ?? null,
      messages: t.messages.map((m) => farmerMessage(m, keysOf(msgFiles.get(m.id), 'TICKET_PHOTO'))),
      canReply: ACTIVE_STATUSES.includes(t.status),
      canReopen: reopenable(t, reopenDays),
    };
  },

  /** F10.5: a reply (OPEN / IN_PROGRESS only; 409 otherwise). The assignee is told. */
  async reply(access: AccessContext, me: OwnFarmer, id: string, input: FarmerReplyInput, client: ClientInfo) {
    await ownTicket(me, id);
    const m = await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const t = await lockTicket(tx, id);
        if (!ACTIVE_STATUSES.includes(t.status))
          throw new ConflictError(
            t.status === 'RESOLVED'
              ? 'This ticket is resolved. Reopen it to continue the conversation.'
              : 'This ticket is closed. Please raise a new ticket.',
          );
        const now = new Date();
        const msg = await tx.ticketMessage.create({
          data: { ticketId: id, authorKind: 'FARMER', authorId: access.userId, body: input.message, createdAt: now },
        });
        await filesService.attach(access, input.photoFileKeys, ['TICKET_PHOTO'], { type: TICKET_MESSAGE_FILE_REF, id: msg.id }, tx);
        await tx.supportTicket.update({ where: { id }, data: { lastMessageAt: now } });
        await auditService.log(
          {
            actorId: access.userId,
            action: SupportAudit.MESSAGE_ADDED,
            entityType: TICKET_ENTITY,
            entityId: id,
            newValues: { messageId: msg.id, authorKind: 'FARMER', internal: false, photos: input.photoFileKeys.length },
            client,
          },
          tx,
        );
        await notifyAssignee(tx, t, me);
        return msg;
      }),
    );
    return farmerMessage(m, input.photoFileKeys);
  },

  /**
   * F10.6: reopen a RESOLVED ticket within support.reopenDays of resolving (409 otherwise): IN_PROGRESS when it
   * has an assignee, else OPEN. Does not count against the open-ticket limit.
   */
  async reopen(access: AccessContext, me: OwnFarmer, id: string, input: ReopenTicketInput, client: ClientInfo) {
    await ownTicket(me, id);
    const reopenDays = await getSetting<number>('support.reopenDays');
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const t = await lockTicket(tx, id);
        const now = new Date();
        if (!reopenable(t, reopenDays, now)) throw new ConflictError('This ticket can no longer be reopened.');
        const status: TicketStatus = t.assigneeId ? 'IN_PROGRESS' : 'OPEN';
        await tx.supportTicket.update({ where: { id }, data: { status, resolvedAt: null, lastMessageAt: now } });
        await tx.ticketEvent.create({
          data: { ticketId: id, event: TicketEvent.REOPENED, fromValue: t.status, toValue: status, actorId: access.userId, createdAt: now },
        });
        let messageId: string | null = null;
        if (input.message) {
          const msg = await tx.ticketMessage.create({
            data: { ticketId: id, authorKind: 'FARMER', authorId: access.userId, body: input.message, createdAt: now },
          });
          messageId = msg.id;
        }
        await auditService.log(
          {
            actorId: access.userId,
            action: SupportAudit.REOPENED,
            entityType: TICKET_ENTITY,
            entityId: id,
            oldValues: { status: t.status },
            newValues: { status, messageId },
            client,
          },
          tx,
        );
        await notifyAssignee(tx, t, me);
      }),
    );
    return this.get(me, id);
  },
};

function farmerMessage(m: { id: string; authorKind: string; body: string; createdAt: Date }, photoKeys: string[]) {
  return {
    id: m.id,
    senderType: m.authorKind === 'FARMER' ? ('FARMER' as const) : ('TEAM' as const),
    message: m.body,
    photoKeys,
    at: m.createdAt,
  };
}
