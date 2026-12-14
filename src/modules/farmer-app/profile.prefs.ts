import { prisma } from '../../database/prisma';

/**
 * Farmer App API F2.10 notification preferences. Keep the imports to `prisma` only (no module imports: this file is
 * imported by notifications.service, so anything else risks an import cycle).
 *
 * Catalog (order fixed): optional ANNOUNCEMENTS (admin messages / campaigns), and the locked reminders the farmer can
 * never turn off. No row = default (enabled). Locked keys are never stored.
 */
export const NOTIFICATION_PREF_KEYS = [
  { key: 'ANNOUNCEMENTS', locked: false, default: true },
  { key: 'ACTIVITY_REMINDERS', locked: true, default: true },
  { key: 'EDUCATION_REMINDERS', locked: true, default: true },
] as const;

export type NotificationPrefKey = (typeof NOTIFICATION_PREF_KEYS)[number]['key'];
export const PREF_BY_KEY = new Map<string, (typeof NOTIFICATION_PREF_KEYS)[number]>(NOTIFICATION_PREF_KEYS.map((p) => [p.key, p]));

export interface PrefItem {
  key: string;
  enabled: boolean;
  locked: boolean;
}

async function list(farmerId: string): Promise<PrefItem[]> {
  const rows = await prisma.farmerNotificationPref.findMany({ where: { farmerId }, select: { key: true, enabled: true } });
  const stored = new Map(rows.map((r) => [r.key, r.enabled]));
  return NOTIFICATION_PREF_KEYS.map((p) => ({
    key: p.key,
    enabled: p.locked ? true : (stored.get(p.key) ?? p.default),
    locked: p.locked,
  }));
}

export const farmerPrefsService = {
  /** F2.10 GET: the full catalog with the farmer's values. */
  async get(farmerId: string) {
    return { preferences: await list(farmerId) };
  },

  /**
   * F2.10 PUT: upserts the optional keys (the validator already refused unknown, locked and duplicate keys).
   * Returns the full list after saving.
   */
  async update(farmerId: string, prefs: { key: string; enabled: boolean }[]) {
    const optional = prefs.filter((p) => PREF_BY_KEY.get(p.key)?.locked === false);
    await prisma.$transaction(
      optional.map((p) =>
        prisma.farmerNotificationPref.upsert({
          where: { farmerId_key: { farmerId, key: p.key } },
          create: { farmerId, key: p.key, enabled: p.enabled },
          update: { enabled: p.enabled },
        }),
      ),
    );
    return { preferences: await list(farmerId) };
  },
};

/**
 * Drops users whose linked live farmer profile turned the optional notification `key` off. Used by
 * notifications.service deliver() for FARMER campaigns (push only; the in-app rows are still stored).
 */
export async function withoutPushOptOut(userIds: string[], key = 'ANNOUNCEMENTS'): Promise<string[]> {
  if (!userIds.length) return userIds;
  // The opted-out farmers are few; a campaign may target many thousands of users (no huge IN list).
  const off = await prisma.farmerNotificationPref.findMany({
    where: { key, enabled: false, farmer: { userId: { not: null }, deletedAt: null } },
    select: { farmer: { select: { userId: true } } },
  });
  if (!off.length) return userIds;
  const skip = new Set(off.map((r) => r.farmer.userId));
  return userIds.filter((u) => !skip.has(u));
}
