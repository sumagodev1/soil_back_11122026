import type { Notification } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { Lang } from './notifications.catalog';
import type { CentreListQuery } from './notifications.validator';

/** Notification Centre for the signed-in user (C16–C20): own notifications only. */
function item(n: Notification, lang: Lang, hasAttachments = false) {
  const tr = (n.translations as Record<string, { title: string; message: string }> | null)?.[lang];
  return {
    id: n.id,
    type: n.type,
    title: tr?.title ?? n.title,
    message: tr?.message ?? n.message,
    createdAt: n.createdAt,
    isRead: !!n.readAt,
    hasAttachments,
    deepLink: n.deepLink,
  };
}

async function own(access: AccessContext, id: string) {
  const n = await prisma.notification.findFirst({ where: { id, userId: access.userId } });
  if (!n) throw new NotFoundError('Notification');
  return n;
}

export const centreService = {
  async list(access: AccessContext, q: CentreListQuery) {
    const where = { userId: access.userId, ...(q.unread ? { readAt: null } : {}) };
    const [rows, total] = await Promise.all([
      prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.notification.count({ where }),
    ]);
    const campaignIds = [...new Set(rows.map((r) => r.campaignId).filter((x): x is string => !!x))];
    const withFiles = new Set(
      (
        await prisma.storedFile.findMany({
          where: { refType: 'notification_campaign', refId: { in: campaignIds }, purpose: 'NOTIFICATION_ATTACHMENT' },
          select: { refId: true },
        })
      ).map((f) => f.refId),
    );
    return paginated(
      rows.map((n) => item(n, q.lang, !!n.campaignId && withFiles.has(n.campaignId))),
      total,
      q.page,
      q.limit,
    );
  },

  async unreadCount(access: AccessContext) {
    return { count: await prisma.notification.count({ where: { userId: access.userId, readAt: null } }) };
  },

  async get(access: AccessContext, id: string, lang: Lang) {
    const n = await own(access, id);
    const files = n.campaignId
      ? await prisma.storedFile.findMany({
          where: { refType: 'notification_campaign', refId: n.campaignId },
          select: { key: true, purpose: true, originalName: true, mimeType: true, sizeBytes: true },
        })
      : [];
    const att = files.filter((f) => f.purpose === 'NOTIFICATION_ATTACHMENT');
    return {
      ...item(n, lang, att.length > 0),
      attachments: att.map((f) => ({ fileKey: f.key, name: f.originalName, mimeType: f.mimeType, sizeBytes: f.sizeBytes })),
      imageKey: files.find((f) => f.purpose === 'NOTIFICATION_IMAGE')?.key ?? null,
    };
  },

  async markRead(access: AccessContext, id: string) {
    const n = await own(access, id);
    if (!n.readAt) await prisma.notification.update({ where: { id }, data: { readAt: new Date() } });
    return centreService.unreadCount(access);
  },

  async markAllRead(access: AccessContext) {
    await prisma.notification.updateMany({ where: { userId: access.userId, readAt: null }, data: { readAt: new Date() } });
    return { count: 0 };
  },
};
