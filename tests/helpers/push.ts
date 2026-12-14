import { randomUUID } from 'node:crypto';
import type { AppClient } from '@prisma/client';
import { prisma } from '../../src/database/prisma';
import { flushPushes } from '../../src/modules/notifications/notifications.engine';
import { capturePush, setPushDriver } from '../../src/modules/notifications/push';

/** Registers an FCM token for the user (as A6 would) and returns it. */
export async function device(userId: string, app: AppClient = 'FARMER', opts: { platform?: string; sessionFamilyId?: string } = {}) {
  const fcmToken = `fcm-${randomUUID()}`;
  await prisma.deviceToken.create({
    data: {
      app,
      deviceId: `dev-${randomUUID()}`,
      userId,
      platform: opts.platform ?? 'android',
      fcmToken,
      sessionFamilyId: opts.sessionFamilyId ?? null,
    },
  });
  return fcmToken;
}

/**
 * Swaps in the capturing push driver. Pushes are fire-and-forget: call `settle()` before reading `sent`.
 * Always `restore()` (in finally).
 */
export function capturePushes(invalid: string[] = []) {
  const c = capturePush(invalid);
  setPushDriver(c.driver);
  return {
    sent: c.sent,
    settle: flushPushes,
    /** Recipients of the captured sends, in order (one entry per device). */
    users: () => c.sent.map((s) => s.target.userId),
    restore: () => setPushDriver(null),
  };
}
