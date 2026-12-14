import type { AppClient, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * FCM registration tokens of app installs (Farmer App API A6). One row per (app, deviceId); a token that moves to
 * another install is removed from the old one. `forUsers` is the lookup a future FCM PushDriver will use.
 */
export const deviceTokens = {
  async upsert(
    db: Db,
    input: {
      app: AppClient;
      deviceId: string;
      userId: string;
      fcmToken: string;
      platform: string;
      appVersion?: string | null;
      sessionFamilyId?: string | null;
    },
  ) {
    const now = new Date();
    const data = {
      userId: input.userId,
      fcmToken: input.fcmToken,
      platform: input.platform,
      appVersion: input.appVersion ?? null,
      sessionFamilyId: input.sessionFamilyId ?? null,
      lastSeenAt: now,
    };
    const row = await db.deviceToken.upsert({
      where: { app_deviceId: { app: input.app, deviceId: input.deviceId } },
      create: { app: input.app, deviceId: input.deviceId, ...data },
      update: data,
    });
    await db.deviceToken.deleteMany({ where: { fcmToken: input.fcmToken, NOT: { id: row.id } } });
    return row;
  },

  /** The token of one install, only when it belongs to `userId`. */
  removeForDevice(db: Db, app: AppClient, deviceId: string, userId: string) {
    return db.deviceToken.deleteMany({ where: { app, deviceId, userId } });
  },

  /** Every token of a user for an app, except the install `exceptDeviceId`. */
  removeForUser(db: Db, userId: string, app: AppClient, exceptDeviceId?: string | null) {
    return db.deviceToken.deleteMany({ where: { userId, app, ...(exceptDeviceId ? { NOT: { deviceId: exceptDeviceId } } : {}) } });
  },

  /** Push targets of users (optionally one app only). */
  async forUsers(userIds: string[], app?: AppClient): Promise<{ userId: string; fcmToken: string; platform: string }[]> {
    if (!userIds.length) return [];
    return prisma.deviceToken.findMany({
      where: { userId: { in: [...new Set(userIds)] }, ...(app ? { app } : {}) },
      select: { userId: true, fcmToken: true, platform: true },
      orderBy: { lastSeenAt: 'desc' },
    });
  },
};
