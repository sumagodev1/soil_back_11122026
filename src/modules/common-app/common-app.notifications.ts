import type { Notification, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { TEMPLATE_EVENTS } from '../notifications/notifications.catalog';
import { getSetting } from '../settings/settings.service';
import { typeOf, type AppKind, type AppLang } from './common-app.catalog';
import type { AppCaller } from './common-app.shared';
import type { NotificationsQuery } from './common-app.validator';

/**
 * App notification centre (Common C16–C20): the caller's notifications of the app they use (its templates and the
 * admin messages sent to that app), within Settings → notifications.retentionDays. Admin-inbox templates are never
 * shown. Same item mapping as the Admin Panel notification centre (centre.service), plus type / category / eventCode.
 */
const ADMIN_MESSAGE = 'ADMIN_MESSAGE';
const CAMPAIGN_REF = 'notification_campaign';

/** Template codes of one app. */
export const codesOfApp = (app: AppKind) => TEMPLATE_EVENTS.filter((e) => e.app === app).map((e) => e.code);

/**
 * The scope shared by C16–C20. `types` (app-level types or categories) narrows it; values matching nothing give an
 * empty scope.
 */
export async function appWhere(app: AppKind, userId: string, types?: string[]): Promise<Prisma.NotificationWhereInput> {
  const days = await getSetting<number>('notifications.retentionDays');
  let codes = codesOfApp(app);
  let admin = true;
  if (types?.length) {
    const wanted = new Set(types);
    const match = (code: string) => {
      const t = typeOf(code);
      return wanted.has(t.type) || wanted.has(t.category);
    };
    codes = codes.filter(match);
    admin = match(ADMIN_MESSAGE);
  }
  const or: Prisma.NotificationWhereInput[] = [];
  if (codes.length) or.push({ type: { in: codes } });
  if (admin) or.push({ type: ADMIN_MESSAGE, campaign: { is: { app } } });
  return {
    userId,
    createdAt: { gte: new Date(Date.now() - days * 86_400_000) },
    ...(or.length ? { OR: or } : { id: { in: [] } }),
  };
}

type StoredLink = { screen?: string; params?: Record<string, unknown> } | null;

export function toItem(n: Notification, lang: AppLang, hasAttachments = false) {
  const tr = (n.translations as Record<string, { title?: string; message?: string }> | null)?.[lang];
  const kind = typeOf(n.type);
  const link = n.deepLink as StoredLink;
  const deepLink =
    link && typeof link.screen === 'string'
      ? link.screen === 'NOTIFICATION_DETAILS'
        ? { screen: 'NOTIFICATION_DETAILS', params: { notificationId: n.id } }
        : { screen: link.screen, params: link.params ?? {} }
      : null;
  return {
    id: n.id,
    type: kind.type,
    category: kind.category,
    eventCode: n.type,
    title: tr?.title || n.title,
    message: tr?.message || n.message,
    createdAt: n.createdAt,
    isRead: !!n.readAt,
    hasAttachments,
    deepLink,
  };
}

async function campaignsWithAttachments(campaignIds: string[]) {
  if (!campaignIds.length) return new Set<string>();
  const rows = await prisma.storedFile.findMany({
    where: { refType: CAMPAIGN_REF, refId: { in: campaignIds }, purpose: 'NOTIFICATION_ATTACHMENT' },
    select: { refId: true },
  });
  return new Set(rows.map((r) => r.refId!));
}

async function own(c: AppCaller, id: string) {
  const n = await prisma.notification.findFirst({ where: { AND: [await appWhere(c.app, c.userId), { id }] } });
  if (!n) throw new NotFoundError('Notification');
  return n;
}

const unread = async (c: AppCaller) => prisma.notification.count({ where: { AND: [await appWhere(c.app, c.userId), { readAt: null }] } });

export const appNotifications = {
  /** C16 */
  async list(c: AppCaller, q: NotificationsQuery, lang: AppLang) {
    const and: Prisma.NotificationWhereInput[] = [await appWhere(c.app, c.userId, q.type)];
    // 'false' means "no filter" (the app's All chip).
    if (q.unread === 'true') and.push({ readAt: null });
    if (q.read === 'true') and.push({ readAt: { not: null } });
    const where: Prisma.NotificationWhereInput = { AND: and };
    const [rows, total] = await Promise.all([
      prisma.notification.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.notification.count({ where }),
    ]);
    const files = await campaignsWithAttachments([...new Set(rows.map((r) => r.campaignId).filter((x): x is string => !!x))]);
    return paginated(
      rows.map((n) => toItem(n, lang, !!n.campaignId && files.has(n.campaignId))),
      total,
      q.page,
      q.limit,
    );
  },

  /** C17 */
  async unreadCount(c: AppCaller) {
    return { unreadCount: await unread(c) };
  },

  /** C18: does not mark it read. Attachments open through C15 (the campaign file rule lets recipients open them). */
  async get(c: AppCaller, id: string, lang: AppLang) {
    const n = await own(c, id);
    const files = n.campaignId
      ? await prisma.storedFile.findMany({
          where: { refType: CAMPAIGN_REF, refId: n.campaignId, purpose: { in: ['NOTIFICATION_ATTACHMENT', 'NOTIFICATION_IMAGE'] } },
          orderBy: [{ createdAt: 'asc' }, { key: 'asc' }],
          select: { key: true, purpose: true, originalName: true, mimeType: true, sizeBytes: true },
        })
      : [];
    const att = files.filter((f) => f.purpose === 'NOTIFICATION_ATTACHMENT');
    return {
      ...toItem(n, lang, att.length > 0),
      attachments: att.map((f) => ({ fileKey: f.key, fileName: f.originalName, mimeType: f.mimeType, sizeBytes: f.sizeBytes })),
      imageFileKey: files.find((f) => f.purpose === 'NOTIFICATION_IMAGE')?.key ?? null,
    };
  },

  /** C19: idempotent. */
  async markRead(c: AppCaller, id: string) {
    const n = await own(c, id);
    if (!n.readAt) await prisma.notification.updateMany({ where: { id, readAt: null }, data: { readAt: new Date() } });
    return { id, isRead: true, unreadCount: await unread(c) };
  },

  /** C20 */
  async markAllRead(c: AppCaller) {
    const { count } = await prisma.notification.updateMany({
      where: { AND: [await appWhere(c.app, c.userId), { readAt: null }] },
      data: { readAt: new Date() },
    });
    return { updatedCount: count };
  },
};
