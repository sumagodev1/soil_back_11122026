import type { NotificationApp, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService, registerFileAccess } from '../files/files.service';
import { getSetting } from '../settings/settings.service';
import { LIMITS, LINK_SCREENS } from './notifications.catalog';
import { deliverPush, storeCampaignMessages, type DeepLink } from './notifications.engine';
import { resolveAudience } from './notifications.audience';
import type { Audience, ListCampaignsQuery, SendInput } from './notifications.validator';

const ENTITY = 'notification_campaign';
export const NotificationAudit = {
  SENT: 'NOTIFICATION_SENT',
  SCHEDULED: 'NOTIFICATION_SCHEDULED',
  CANCELLED: 'NOTIFICATION_CANCELLED',
  TEMPLATE_UPDATED: 'NOTIFICATION_TEMPLATE_UPDATED',
} as const;

// Recipients of a message, and admins who may see the history, may open its attachments.
registerFileAccess(ENTITY, async (access, campaignId) => {
  if (access.can('notifications:view')) return true;
  return !!(await prisma.notification.findFirst({ where: { campaignId, userId: access.userId }, select: { id: true } }));
});

async function checkRules(input: SendInput) {
  const lim = LIMITS[input.app];
  const len = (s: string, [min, max]: [number, number], what: string) => {
    if (s.length < min || s.length > max) throw new BadRequestError(`${what} must be ${min}–${max} characters`);
  };
  len(input.title, lim.title, 'Title');
  len(input.message, lim.message, 'Message');
  if (input.attachments.length) {
    if (input.app !== 'FARMER') throw new BadRequestError('Attachments are for farmer messages only');
    const max = await getSetting<number>('notifications.farmerMaxAttachments');
    if (input.attachments.length > max) throw new BadRequestError(`At most ${max} attachments`);
  }
  if ((input.imageKey || input.link) && input.app !== 'DISTRIBUTOR')
    throw new BadRequestError('Image and link are for distributor messages only');
  if (input.link && !LINK_SCREENS[input.app].includes(input.link.screen))
    throw new BadRequestError(`Unknown app screen ${input.link.screen}`);
  if (input.scheduleAt && input.scheduleAt.getTime() <= Date.now() + 60_000)
    throw new BadRequestError('Schedule a time at least a minute from now');
}

/** Sends a campaign now: resolves the audience again (it may have changed since it was scheduled). */
async function deliver(id: string) {
  const c = await prisma.notificationCampaign.findUniqueOrThrow({ where: { id } });
  const { userIds } = await resolveAudience(c.app, c.audience as Audience);
  const items = await prisma.$transaction(
    async (tx) => {
      // Guard against two runners sending the same campaign (the loser pushes nothing either).
      const claimed = await tx.notificationCampaign.updateMany({
        where: { id, status: 'SCHEDULED' },
        data: { status: 'SENT', sentAt: new Date(), recipientCount: userIds.length },
      });
      if (!claimed.count) return [];
      return storeCampaignMessages({ id, title: c.title, message: c.message, deepLink: c.deepLink as DeepLink | null }, userIds, tx);
    },
    { timeout: 300_000 },
  );
  // After the commit. Farmer App F2.10 (in push.ts): farmers who turned ANNOUNCEMENTS off get the in-app message only.
  deliverPush(c.app, items);
  return userIds.length;
}

async function readCounts(ids: string[]) {
  if (!ids.length) return new Map<string, number>();
  const rows = await prisma.notification.groupBy({
    by: ['campaignId'],
    where: { campaignId: { in: ids }, readAt: { not: null } },
    _count: true,
  });
  return new Map(rows.map((r) => [r.campaignId!, r._count]));
}

/** Admin "Send Notification" and history (A16, Admin Panel §10.2). */
export const notificationsService = {
  async preview(app: NotificationApp, audience: Audience) {
    const { matched, reachable, withoutLogin } = await resolveAudience(app, audience);
    return { matched, reachable, withoutLogin };
  },

  async send(access: AccessContext, input: SendInput, client: ClientInfo) {
    await checkRules(input);
    const { reachable } = await resolveAudience(input.app, input.audience);
    if (!reachable) throw new BadRequestError('No recipient with app login matches this audience');
    const c = await prisma.$transaction(async (tx) => {
      const row = await tx.notificationCampaign.create({
        data: {
          app: input.app,
          audience: input.audience as Prisma.InputJsonValue,
          title: input.title,
          message: input.message,
          deepLink: (input.link ?? undefined) as Prisma.InputJsonValue | undefined,
          imageKey: input.imageKey ?? null,
          scheduleAt: input.scheduleAt ?? null,
          recipientCount: reachable,
          createdById: access.userId,
        },
      });
      const ref = { type: ENTITY, id: row.id };
      await filesService.attach(access, input.attachments, ['NOTIFICATION_ATTACHMENT'], ref, tx);
      if (input.imageKey) await filesService.attach(access, [input.imageKey], ['NOTIFICATION_IMAGE'], ref, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: input.scheduleAt ? NotificationAudit.SCHEDULED : NotificationAudit.SENT,
          entityType: ENTITY,
          entityId: row.id,
          newValues: {
            app: input.app,
            audience: input.audience,
            title: input.title,
            recipients: reachable,
            scheduleAt: input.scheduleAt ?? null,
          },
          client,
        },
        tx,
      );
      return row;
    });
    if (!input.scheduleAt) await deliver(c.id);
    return notificationsService.get(c.id);
  },

  async list(q: ListCampaignsQuery) {
    const where: Prisma.NotificationCampaignWhereInput = {
      ...(q.app ? { app: q.app } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.search
        ? { OR: [{ title: { contains: q.search, mode: 'insensitive' } }, { message: { contains: q.search, mode: 'insensitive' } }] }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.notificationCampaign.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.notificationCampaign.count({ where }),
    ]);
    const reads = await readCounts(rows.map((r) => r.id));
    return paginated(
      rows.map((r) => ({ ...r, readCount: reads.get(r.id) ?? 0 })),
      total,
      q.page,
      q.limit,
    );
  },

  async get(id: string) {
    const c = await prisma.notificationCampaign.findUnique({ where: { id } });
    if (!c) throw new NotFoundError('Notification');
    const [files, reads, recipients] = await Promise.all([
      prisma.storedFile.findMany({
        where: { refType: ENTITY, refId: id },
        select: { key: true, purpose: true, originalName: true, mimeType: true, sizeBytes: true },
      }),
      readCounts([id]),
      prisma.notification.findMany({
        where: { campaignId: id },
        select: { userId: true, readAt: true },
        orderBy: { readAt: { sort: 'desc', nulls: 'last' } },
        take: 500,
      }),
    ]);
    const users = await prisma.user.findMany({
      where: { id: { in: recipients.map((r) => r.userId) } },
      select: { id: true, firstName: true, lastName: true, phone: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return {
      ...c,
      readCount: reads.get(id) ?? 0,
      attachments: files
        .filter((f) => f.purpose === 'NOTIFICATION_ATTACHMENT')
        .map((f) => ({ fileKey: f.key, name: f.originalName, mimeType: f.mimeType, sizeBytes: f.sizeBytes })),
      recipients: recipients.map((r) => {
        const u = byId.get(r.userId);
        return {
          userId: r.userId,
          name: u ? [u.firstName, u.lastName].filter(Boolean).join(' ') : '—',
          phone: u?.phone ?? null,
          readAt: r.readAt,
        };
      }),
    };
  },

  async cancel(access: AccessContext, id: string, reason: string, client: ClientInfo) {
    const c = await prisma.notificationCampaign.findUnique({ where: { id } });
    if (!c) throw new NotFoundError('Notification');
    const done = await prisma.$transaction(async (tx) => {
      const r = await tx.notificationCampaign.updateMany({
        where: { id, status: 'SCHEDULED' },
        data: { status: 'CANCELLED', cancelReason: reason },
      });
      if (r.count)
        await auditService.log(
          {
            actorId: access.userId,
            action: NotificationAudit.CANCELLED,
            entityType: ENTITY,
            entityId: id,
            oldValues: { status: c.status },
            newValues: { status: 'CANCELLED', reason },
            client,
          },
          tx,
        );
      return r.count;
    });
    if (!done) throw new BadRequestError('Only scheduled messages that have not been sent can be cancelled');
    return notificationsService.get(id);
  },

  /** Job: sends scheduled campaigns whose time has come. */
  async sendDue() {
    const due = await prisma.notificationCampaign.findMany({
      where: { status: 'SCHEDULED', scheduleAt: { lte: new Date() } },
      select: { id: true },
      take: 20,
    });
    let sent = 0;
    for (const c of due) {
      try {
        sent += await deliver(c.id);
      } catch {
        await prisma.notificationCampaign.updateMany({ where: { id: c.id, status: 'SCHEDULED' }, data: { status: 'FAILED' } });
      }
    }
    return { campaigns: due.length, notifications: sent };
  },
};
