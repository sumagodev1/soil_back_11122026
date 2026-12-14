import { createSign } from 'node:crypto';
import type { AppClient, NotificationApp } from '@prisma/client';
import { env, isTest } from '../../config/env';
import { prisma } from '../../database/prisma';
import { logger } from '../../utils/logger';
import { withoutPushOptOut } from '../farmer-app/profile.prefs';
import { appWhere } from '../common-app/common-app.notifications';

/**
 * Push delivery (Farmer App API §6.1) for the mobile apps (FARMER / DISTRIBUTOR / OFFICER). The notification engine
 * stores the in-app rows and hands one PushItem per recipient to `sendPush` (after the commit when wrapped in
 * afterCommitPushes). `sendPush` drops opted-out farmers (ANNOUNCEMENTS off → no push for admin messages), looks up
 * the recipients' device tokens of that app (only tokens of a live session), builds the §6.1 payload in each user's
 * language and hands it to the PushDriver. Tokens the driver reports invalid are deleted. A failed push never
 * removes the in-app record; errors are logged by the caller.
 *
 * Drivers: FCM HTTP v1 when FCM_PROJECT_ID + FCM_CLIENT_EMAIL + FCM_PRIVATE_KEY are set (never in tests), else the
 * log driver. Tests use `capturePush()`.
 */

export interface DeepLink {
  screen: string;
  params?: Record<string, string>;
}

/** One stored in-app notification to push to its recipient. */
export interface PushItem {
  userId: string;
  notificationId: string | null;
  /** Notification type (template code or ADMIN_MESSAGE). */
  type: string;
  /** English text. */
  title: string;
  message: string;
  /** { mr: { title, message }, hi: {...} } */
  translations?: Record<string, { title: string; message: string }> | null;
  deepLink: DeepLink | null;
  createdAt: Date;
}

/** The FCM HTTP v1 `message` of §6.1, without the `token`. All data values are strings. */
export interface PushPayload {
  notification: { title: string; body: string };
  data: Record<string, string>;
  android: { priority: 'high'; notification: { channel_id: string } };
  apns: { payload: { aps: { sound: string; badge: number } } };
}

export interface PushTarget {
  app: AppClient;
  userId: string;
  token: string;
  platform: string;
}

export interface PushSend {
  target: PushTarget;
  message: PushPayload;
}

export interface PushDriver {
  readonly name: string;
  /** Sends every message; returns the tokens the provider reported as no longer valid. Throws only on total failure. */
  send(sends: PushSend[]): Promise<{ invalidTokens: string[] }>;
}

// ── Drivers ─────────────────────────────────────────────────────────────────

/** No provider configured: logs the count only (never the text). */
export const logPush: PushDriver = {
  name: 'log',
  async send(sends) {
    if (sends.length) logger.debug({ messages: sends.length }, 'Push not configured: in-app notification only');
    return { invalidTokens: [] };
  },
};

/** Test driver: captures every send. Tokens in `invalid` are reported back as invalid (and get deleted). */
export function capturePush(invalid: string[] = []) {
  const sent: PushSend[] = [];
  const driver: PushDriver = {
    name: 'capture',
    async send(sends) {
      sent.push(...sends);
      return { invalidTokens: sends.map((s) => s.target.token).filter((t) => invalid.includes(t)) };
    },
  };
  return { driver, sent };
}

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_CONCURRENCY = 10;
const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');

interface FcmConfig {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  timeoutMs: number;
}

/** FCM HTTP v1: service-account JWT → OAuth access token (cached until a minute before it expires). */
export function fcmPush(cfg: FcmConfig, fetchImpl: typeof fetch = fetch): PushDriver {
  let cached: { token: string; expiresAt: number } | null = null;
  let pending: Promise<string> | null = null;

  async function fetchToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: cfg.clientEmail, scope: FCM_SCOPE, aud: GOOGLE_TOKEN_URL, iat: now, exp: now + 3600 }));
    const signature = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(cfg.privateKey).toString('base64url');
    const res = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${head}.${claims}.${signature}`,
      }).toString(),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!res.ok) throw new Error(`FCM OAuth token request answered ${res.status}`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('FCM OAuth token response has no access_token');
    cached = { token: body.access_token, expiresAt: Date.now() + Math.max(60, (body.expires_in ?? 3600) - 60) * 1000 };
    return body.access_token;
  }

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    pending ??= fetchToken().finally(() => (pending = null));
    return pending;
  }

  type Outcome = 'ok' | 'invalid' | 'failed';
  async function sendOne(s: PushSend, retried = false): Promise<Outcome> {
    const res = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/messages:send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await accessToken()}` },
      body: JSON.stringify({ message: { token: s.target.token, ...s.message } }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (res.ok) return 'ok';
    const err = ((await res.json().catch(() => ({}))) as { error?: FcmError }).error;
    if (res.status === 401 && !retried) {
      cached = null;
      return sendOne(s, true);
    }
    if (isInvalidToken(err)) return 'invalid';
    logger.warn({ status: res.status, fcmStatus: err?.status, app: s.target.app }, 'FCM push failed');
    return 'failed';
  }

  return {
    name: 'fcm',
    async send(sends) {
      const invalidTokens: string[] = [];
      let failed = 0;
      for (let i = 0; i < sends.length; i += FCM_CONCURRENCY) {
        const batch = sends.slice(i, i + FCM_CONCURRENCY);
        const results = await Promise.allSettled(batch.map((s) => sendOne(s)));
        results.forEach((r, j) => {
          if (r.status === 'fulfilled' && r.value === 'invalid') invalidTokens.push(batch[j]!.target.token);
          else if (r.status === 'rejected' || r.value !== 'ok') failed++;
        });
        // OAuth itself failing: stop instead of hammering Google with every message.
        if (results.some((r) => r.status === 'rejected' && /OAuth/.test(String(r.reason)))) {
          throw new Error(`FCM OAuth failed; ${sends.length - i - batch.length} pushes not attempted`);
        }
      }
      if (failed) logger.warn({ failed, total: sends.length }, 'Some FCM pushes failed (in-app kept)');
      return { invalidTokens };
    },
  };
}

interface FcmError {
  code?: number;
  status?: string;
  message?: string;
  details?: { '@type'?: string; errorCode?: string }[];
}

/**
 * The token itself is dead: UNREGISTERED (app uninstalled / token expired), or INVALID_ARGUMENT about the token.
 * An INVALID_ARGUMENT about another field of the message is a payload problem: logged, the token is kept.
 */
export function isInvalidToken(err: FcmError | undefined): boolean {
  if (!err) return false;
  const codes = [err.status, ...(err.details ?? []).map((d) => d.errorCode)];
  if (codes.includes('UNREGISTERED')) return true;
  return codes.includes('INVALID_ARGUMENT') && /registration token|\btoken\b/i.test(err.message ?? '');
}

export const fcmConfigured = () => !!(env.FCM_PROJECT_ID && env.FCM_CLIENT_EMAIL && env.FCM_PRIVATE_KEY);

function defaultDriver(): PushDriver {
  if (isTest || !fcmConfigured()) return logPush;
  return fcmPush({
    projectId: env.FCM_PROJECT_ID,
    clientEmail: env.FCM_CLIENT_EMAIL,
    privateKey: env.FCM_PRIVATE_KEY.replace(/\\n/g, '\n'),
    timeoutMs: env.FCM_TIMEOUT_MS,
  });
}

let driver: PushDriver | null = null;
export const getPushDriver = (): PushDriver => (driver ??= defaultDriver());
/** Replaces the driver (tests: `setPushDriver(capturePush().driver)`, then `setPushDriver(null)` for the default). */
export const setPushDriver = (d: PushDriver | null) => {
  driver = d;
};

// ── Pipeline ────────────────────────────────────────────────────────────────

const CHUNK = 1000;
const LANGS = ['en', 'mr', 'hi'];
const MOBILE_APPS: readonly string[] = ['FARMER', 'DISTRIBUTOR', 'OFFICER'] satisfies AppClient[];

async function chunked<T>(ids: string[], fn: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(...(await fn(ids.slice(i, i + CHUNK))));
  return out;
}

/** Device tokens of the users for the app, without tokens whose app session has ended. */
async function activeTokens(app: AppClient, userIds: string[]) {
  const rows = await chunked(userIds, (part) =>
    prisma.deviceToken.findMany({
      where: { app, userId: { in: part } },
      select: { userId: true, fcmToken: true, platform: true, sessionFamilyId: true },
      orderBy: { lastSeenAt: 'desc' },
    }),
  );
  const families = [...new Set(rows.map((r) => r.sessionFamilyId).filter((f): f is string => !!f))];
  const ended = new Set(
    (
      await chunked(families, (part) =>
        prisma.appSession.findMany({ where: { familyId: { in: part }, endedAt: { not: null } }, select: { familyId: true } }),
      )
    ).map((s) => s.familyId),
  );
  return rows.filter((r) => !r.sessionFamilyId || !ended.has(r.sessionFamilyId));
}

/** App language per user: farmer profile language (Farmer app), else the language chosen at login, else English. */
async function languages(app: AppClient, userIds: string[]) {
  const out = new Map<string, string>();
  const accounts = await chunked(userIds, (part) =>
    prisma.appAccount.findMany({ where: { app, userId: { in: part } }, select: { userId: true, language: true } }),
  );
  for (const a of accounts) if (a.language) out.set(a.userId, a.language);
  if (app === 'FARMER') {
    const farmers = await chunked(userIds, (part) =>
      prisma.farmerProfile.findMany({ where: { userId: { in: part }, deletedAt: null }, select: { userId: true, language: true } }),
    );
    for (const f of farmers) if (f.userId && f.language) out.set(f.userId, f.language);
  }
  return out;
}

/** Badge = the C17 unread count of that app: the app's own types and campaigns within the retention window. */
async function unreadCounts(client: AppClient, userIds: string[]) {
  const counts = await Promise.all(
    userIds.map(
      async (userId) =>
        [userId, await prisma.notification.count({ where: { ...(await appWhere(client, userId)), readAt: null } })] as const,
    ),
  );
  return new Map(counts);
}

/** The §6.1 payload of one item in one language. */
export function pushPayload(app: AppClient, item: PushItem, lang: string, badge: number): PushPayload {
  const tr = lang !== 'en' && LANGS.includes(lang) ? item.translations?.[lang] : undefined;
  let link = item.deepLink;
  // §6.2 NOTIFICATION_DETAILS opens the in-app item: give it this recipient's notificationId.
  if (link?.screen === 'NOTIFICATION_DETAILS' && item.notificationId) {
    link = { screen: link.screen, params: { ...(link.params ?? {}), notificationId: item.notificationId } };
  }
  return {
    notification: { title: tr?.title || item.title, body: tr?.message || item.message },
    data: {
      ...(item.notificationId ? { notificationId: item.notificationId } : {}),
      type: item.type,
      appType: app.toLowerCase(),
      ...(link ? { deepLink: JSON.stringify({ screen: link.screen, params: link.params ?? {} }) } : {}),
      createdAt: item.createdAt.toISOString(),
    },
    android: { priority: 'high', notification: { channel_id: 'sct_default' } },
    apns: { payload: { aps: { sound: 'default', badge } } },
  };
}

/** Pushes stored notifications of one app to their recipients' devices. ADMIN (web inbox) is never pushed. */
export async function sendPush(app: NotificationApp, items: PushItem[]): Promise<number> {
  if (!items.length || !MOBILE_APPS.includes(app)) return 0;
  const client = app as AppClient;
  let list = items;
  if (client === 'FARMER' && list.some((i) => i.type === 'ADMIN_MESSAGE')) {
    // F2.10: ANNOUNCEMENTS off → admin messages stay in-app only.
    const keep = new Set(await withoutPushOptOut([...new Set(list.filter((i) => i.type === 'ADMIN_MESSAGE').map((i) => i.userId))]));
    list = list.filter((i) => i.type !== 'ADMIN_MESSAGE' || keep.has(i.userId));
  }
  const tokens = await activeTokens(client, [...new Set(list.map((i) => i.userId))]);
  if (!tokens.length) return 0;
  const byUser = new Map<string, typeof tokens>();
  for (const t of tokens) byUser.set(t.userId, [...(byUser.get(t.userId) ?? []), t]);
  const users = [...byUser.keys()];
  const [langs, unread] = await Promise.all([languages(client, users), unreadCounts(client, users)]);
  const sends: PushSend[] = [];
  for (const item of list) {
    const lang = langs.get(item.userId) ?? 'en';
    for (const t of byUser.get(item.userId) ?? []) {
      sends.push({
        target: { app: client, userId: item.userId, token: t.fcmToken, platform: t.platform },
        message: pushPayload(client, item, lang, unread.get(item.userId) ?? 0),
      });
    }
  }
  if (!sends.length) return 0;
  const { invalidTokens } = await getPushDriver().send(sends);
  if (invalidTokens.length) {
    const removed = await prisma.deviceToken.deleteMany({ where: { app: client, fcmToken: { in: [...new Set(invalidTokens)] } } });
    logger.info({ removed: removed.count }, 'Removed device tokens reported invalid by the push provider');
  }
  return sends.length;
}
