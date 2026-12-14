import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NotificationApp, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { logger } from '../../utils/logger';
import { EVENT_BY_CODE, render, type LangText } from './notifications.catalog';
import { sendPush, type DeepLink, type PushItem } from './push';

export type { DeepLink, PushDriver, PushItem } from './push';
export { capturePush, logPush, setPushDriver } from './push';

/**
 * The notification engine (Development Plan §1.6). In-app notifications are always stored; push is
 * extra, and a failed push never removes the in-app record. Other modules call `notify`.
 */

const CHUNK = 1000;

async function store(rows: Prisma.NotificationCreateManyInput[], tx: Prisma.TransactionClient) {
  for (let i = 0; i < rows.length; i += CHUNK) await tx.notification.createMany({ data: rows.slice(i, i + CHUNK) });
}

/** Pushes held back while `afterCommitPushes` runs (so a rolled-back transaction never pushes). */
const heldPushes = new AsyncLocalStorage<(() => void)[]>();

const inFlight = new Set<Promise<unknown>>();

/** Resolves once every push started so far has finished (tests; graceful shutdown). */
export async function flushPushes(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

/**
 * Pushes stored notifications (push.ts: device tokens, language, §6.1 payload, driver). Never awaited by the request:
 * errors are logged. Inside `afterCommitPushes` the push waits for the commit.
 */
function deliverPush(app: NotificationApp, items: PushItem[]) {
  if (!items.length || app === 'ADMIN') return;
  const send = () => {
    const p: Promise<unknown> = sendPush(app, items)
      .catch((err) => logger.warn({ err }, 'Push delivery failed (in-app kept)'))
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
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
  const createdAt = new Date();
  const rows = userIds.map((userId) => {
    const vars = typeof input.vars === 'function' ? input.vars(userId) : (input.vars ?? {});
    const tr: Record<string, { title: string; message: string }> = {};
    for (const l of ['mr', 'hi'] as const) {
      if (title[l] || message[l]) tr[l] = { title: render(title[l] || title.en!, vars), message: render(message[l] || message.en!, vars) };
    }
    const link = typeof input.deepLink === 'function' ? input.deepLink(userId) : input.deepLink;
    return {
      id: randomUUID(),
      userId,
      createdAt,
      type: input.template,
      title: render(title.en!, vars).slice(0, 200),
      message: render(message.en!, vars).slice(0, 2000),
      translations: Object.keys(tr).length ? tr : undefined,
      deepLink: (link ?? undefined) as Prisma.InputJsonValue | undefined,
    };
  });
  await store(rows, tx);
  // One push per recipient (§6.1: its own notificationId, text in the user's language and deep link).
  deliverPush(
    event.app,
    rows.map((r) => ({
      userId: r.userId,
      notificationId: r.id,
      type: r.type,
      title: r.title,
      message: r.message,
      translations: r.translations ?? null,
      deepLink: (r.deepLink as DeepLink | undefined) ?? null,
      createdAt,
    })),
  );
  return rows.length;
}

/** Stores one admin message for many users (a campaign). Returns the stored rows as push items (send them with deliverPush after the commit). */
export async function storeCampaignMessages(
  c: { id: string; title: string; message: string; deepLink: DeepLink | null },
  userIds: string[],
  tx: Prisma.TransactionClient,
): Promise<PushItem[]> {
  const createdAt = new Date();
  const deepLink = c.deepLink ?? { screen: 'NOTIFICATION_DETAILS', params: { campaignId: c.id } };
  const rows = userIds.map((userId) => ({ id: randomUUID(), userId, createdAt }));
  await store(
    rows.map((r) => ({
      ...r,
      type: 'ADMIN_MESSAGE',
      title: c.title,
      message: c.message,
      campaignId: c.id,
      deepLink: deepLink as unknown as Prisma.InputJsonValue,
    })),
    tx,
  );
  return rows.map((r) => ({
    userId: r.userId,
    notificationId: r.id,
    type: 'ADMIN_MESSAGE',
    title: c.title,
    message: c.message,
    deepLink,
    createdAt,
  }));
}
export { deliverPush };
