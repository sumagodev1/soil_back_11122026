import { AsyncLocalStorage } from 'node:async_hooks';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { logger } from '../../utils/logger';
import { EVENT_BY_CODE, render, type LangText } from './notifications.catalog';

/**
 * The notification engine (Development Plan §1.6). In-app notifications are always stored; push is
 * extra, and a failed push never removes the in-app record. Other modules call `notify`.
 */
export interface DeepLink {
  screen: string;
  params?: Record<string, string>;
}

/** Push delivery. Logs only until SCT provides FCM credentials (device tokens come with the apps). */
export interface PushDriver {
  send(userIds: string[], title: string, message: string, deepLink?: DeepLink | null): Promise<void>;
}
export const logPush: PushDriver = {
  async send(userIds, title) {
    logger.debug({ recipients: userIds.length, title }, 'Push not configured: in-app notification only');
  },
};
let push: PushDriver = logPush;
export const setPushDriver = (d: PushDriver) => (push = d);

const CHUNK = 1000;

async function store(rows: Prisma.NotificationCreateManyInput[], tx: Prisma.TransactionClient) {
  for (let i = 0; i < rows.length; i += CHUNK) await tx.notification.createMany({ data: rows.slice(i, i + CHUNK) });
}

/** Pushes held back while `afterCommitPushes` runs (so a rolled-back transaction never pushes). */
const heldPushes = new AsyncLocalStorage<(() => void)[]>();

function deliverPush(userIds: string[], title: string, message: string, deepLink?: DeepLink | null) {
  if (!userIds.length) return;
  const send = () => {
    push.send(userIds, title, message, deepLink).catch((err) => logger.warn({ err }, 'Push delivery failed (in-app kept)'));
  };
  const held = heldPushes.getStore();
  if (held) held.push(send);
  else send();
}

/**
 * Runs `fn` (typically a `prisma.$transaction`) and sends the pushes that `notify` produced inside it only
 * after it resolved, i.e. after the commit. When `fn` throws, the held pushes are dropped (the in-app rows
 * were rolled back with the transaction).
 */
export async function afterCommitPushes<T>(fn: () => Promise<T>): Promise<T> {
  const held: (() => void)[] = [];
  const result = await heldPushes.run(held, fn);
  for (const send of held) send();
  return result;
}

/**
 * Sends a template notification. `vars` and `deepLink` are the same for everyone, or one per user (functions;
 * step 18a: each distributor's own task copy). Returns how many were stored; 0 when the template is switched off.
 */
export async function notify(
  input: {
    template: string;
    userIds: string[];
    vars?: Record<string, string> | ((userId: string) => Record<string, string>);
    deepLink?: DeepLink | null | ((userId: string) => DeepLink | null);
  },
  tx: Prisma.TransactionClient = prisma,
): Promise<number> {
  const event = EVENT_BY_CODE.get(input.template);
  if (!event) throw new Error(`Unknown notification template ${input.template}`);
  const userIds = [...new Set(input.userIds)];
  if (!userIds.length) return 0;
  const t = await tx.notificationTemplate.findUnique({ where: { code: input.template } });
  if (t && !t.isActive) return 0;
  const title = (t?.title as LangText | undefined) ?? { en: event.title };
  const message = (t?.message as LangText | undefined) ?? { en: event.message };
  const rows = userIds.map((userId) => {
    const vars = typeof input.vars === 'function' ? input.vars(userId) : (input.vars ?? {});
    const tr: Record<string, { title: string; message: string }> = {};
    for (const l of ['mr', 'hi'] as const) {
      if (title[l] || message[l]) tr[l] = { title: render(title[l] || title.en!, vars), message: render(message[l] || message.en!, vars) };
    }
    const link = typeof input.deepLink === 'function' ? input.deepLink(userId) : input.deepLink;
    return {
      userId,
      type: input.template,
      title: render(title.en!, vars).slice(0, 200),
      message: render(message.en!, vars).slice(0, 2000),
      translations: Object.keys(tr).length ? tr : undefined,
      deepLink: (link ?? undefined) as Prisma.InputJsonValue | undefined,
    };
  });
  await store(rows, tx);
  // One push for everyone; with a deep link per user, one push per user (each with its own text and link).
  if (typeof input.deepLink !== 'function') deliverPush(userIds, rows[0]!.title, rows[0]!.message, input.deepLink);
  else for (const r of rows) deliverPush([r.userId], r.title, r.message, (r.deepLink as DeepLink | undefined) ?? null);
  return rows.length;
}

/** Stores one admin message for many users (a campaign). */
export async function storeCampaignMessages(
  c: { id: string; title: string; message: string; deepLink: DeepLink | null },
  userIds: string[],
  tx: Prisma.TransactionClient,
) {
  await store(
    userIds.map((userId) => ({
      userId,
      type: 'ADMIN_MESSAGE',
      title: c.title,
      message: c.message,
      campaignId: c.id,
      deepLink: (c.deepLink ?? { screen: 'NOTIFICATION_DETAILS', params: { campaignId: c.id } }) as unknown as Prisma.InputJsonValue,
    })),
    tx,
  );
}
export { deliverPush };
