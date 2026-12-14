import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FORCE_UPDATE_MESSAGE } from '../../src/modules/common-app/force-update';
import { afterCommitPushes, flushPushes, notify } from '../../src/modules/notifications/notifications.engine';
import { setPushDriver } from '../../src/modules/notifications/push';
import { api, bearer, createUser, P, prisma, superAdmin } from '../helpers/api';
import { call, farmer, makeWorld, setting, type TestFarmer, type World } from '../helpers/meetings';
import { capturePushes, device } from '../helpers/push';

/**
 * Farmer App API platform follow-ups: §5.5 426 FORCE_UPDATE on the mobile-app routes, and §6.1 push delivery
 * (PushDriver, device tokens, language, payload, invalid-token clean-up, ANNOUNCEMENTS opt-out, never blocking).
 */

let w: World;
let f: TestFarmer;
beforeAll(async () => {
  w = await makeWorld();
  f = await farmer(w.village.id);
});

describe('§5.5 426 FORCE_UPDATE', () => {
  const PLAY = 'https://play.google.com/store/apps/details?id=sct.farmer';
  const APPLE = 'https://apps.apple.com/app/sct-farmer/id1';
  beforeAll(async () => {
    await setting('app.farmer.minVersion', '2.0.0');
    await setting('app.farmer.androidStoreUrl', PLAY);
    await setting('app.farmer.iosStoreUrl', APPLE);
  });
  afterAll(async () => {
    await setting('app.farmer.minVersion', '');
    await setting('app.farmer.androidStoreUrl', '');
    await setting('app.farmer.iosStoreUrl', '');
  });
  const app = (version?: string, extra: Record<string, string> = { 'X-App-Type': 'farmer' }) => ({
    ...extra,
    ...(version ? { 'X-App-Version': version } : {}),
  });

  it('blocks an app below the minimum version with the store link of its platform', async () => {
    const res = await api()
      .get(`${P}/farmer/profile`)
      .set(bearer(f.session!.token))
      .set(app('1.9.9', { 'X-App-Type': 'Farmer', 'X-Platform': 'android' }));
    expect(res.status).toBe(426);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'FORCE_UPDATE',
        message: FORCE_UPDATE_MESSAGE,
        details: [
          { field: 'minVersion', message: '2.0.0' },
          { field: 'storeUrl', message: PLAY },
        ],
      },
    });
    // iOS; no platform → both links; no X-App-Type on /farmer → the Farmer app; checked before authentication.
    const ios = await api()
      .get(`${P}/farmer/profile`)
      .set(app('1.0.0', { 'X-App-Type': 'farmer', 'X-Platform': 'ios' }));
    expect(ios.status).toBe(426);
    expect(ios.body.error.details[1]).toEqual({ field: 'storeUrl', message: APPLE });
    const bare = await api().get(`${P}/farmer/profile`).set(app('1.5.0', {}));
    expect(bare.status).toBe(426);
    expect(bare.body.error.details).toEqual([
      { field: 'minVersion', message: '2.0.0' },
      { field: 'storeUrl.android', message: PLAY },
      { field: 'storeUrl.ios', message: APPLE },
    ]);
  });

  it('covers OTP login, app refresh and /common/*, but never C1 app-config', async () => {
    const otp = await api().post(`${P}/auth/otp/request`).set(app('1.0.0')).send({ mobile: '9876543210' });
    expect(otp.status).toBe(426);
    const verify = await api().post(`${P}/auth/otp/verify`).set(app('1.0.0')).send({});
    expect(verify.status).toBe(426);
    const refresh = await api().post(`${P}/auth/token/refresh`).set(app('1.0.0')).send({ refreshToken: 'x' });
    expect(refresh.status).toBe(426);
    const common = await api().get(`${P}/common/masters/countries`).set(bearer(f.session!.token)).set(app('1.0.0'));
    expect(common.status).toBe(426);
    const token = await api().put(`${P}/common/device-token`).set(app('1.0.0')).send({});
    expect(token.status).toBe(426);
    const c1 = await api()
      .get(`${P}/common/app-config`)
      .set(app('1.0.0', { 'X-App-Type': 'farmer', 'X-Platform': 'android' }));
    expect(c1.status).toBe(200);
    expect(c1.body.data).toMatchObject({ forceUpdate: true, minVersion: '2.0.0', storeUrl: { android: PLAY, ios: APPLE } });
  });

  it('allows the minimum version and newer, a missing or unparsable version, and other apps', async () => {
    const profile = (h: Record<string, string>) => api().get(`${P}/farmer/profile`).set(bearer(f.session!.token)).set(h);
    expect((await profile(app('2.0.0'))).status).toBe(200);
    expect((await profile(app('10.1.0'))).status).toBe(200);
    expect((await profile(app())).status).toBe(200);
    expect((await profile(app('abc'))).status).toBe(200);
    // The distributor app has no minimum: not blocked (401: no token).
    const dist = await api()
      .get(`${P}/common/masters/countries`)
      .set(app('0.0.1', { 'X-App-Type': 'distributor' }));
    expect(dist.status).toBe(401);
    // Unknown X-App-Type on /common: left to the route (no token → 401), not 426.
    expect(
      (
        await api()
          .get(`${P}/common/masters/countries`)
          .set(app('0.0.1', { 'X-App-Type': 'web' }))
      ).status,
    ).toBe(401);
  });

  it('never affects admin routes', async () => {
    const admin = await superAdmin();
    const old = app('0.0.1');
    expect((await api().get(`${P}/farmers`).set(bearer(admin.token)).set(old)).status).toBe(200);
    expect((await api().get(`${P}/me`).set(bearer(admin.token)).set(old)).status).toBe(200);
    expect((await api().get(`${P}/settings`).set(bearer(admin.token)).set(old)).status).toBe(200);
    const login = await api().post(`${P}/auth/login`).set(old).send({ identifier: 'nobody@example.com', password: 'Wrong#Pass1' });
    expect(login.status).not.toBe(426);
  });
});

describe('§6.1 push delivery', () => {
  let saved: Awaited<ReturnType<typeof prisma.notificationTemplate.findUnique>>;
  beforeAll(async () => {
    saved = await prisma.notificationTemplate.findUnique({ where: { code: 'BIRTHDAY_FARMER' } });
    const text = {
      title: { en: 'Happy Birthday, {{name}}!', mr: 'वाढदिवसाच्या शुभेच्छा, {{name}}!' },
      message: { en: 'Best wishes from SCT.', mr: 'SCT कडून शुभेच्छा.' },
    };
    await prisma.notificationTemplate.upsert({
      where: { code: 'BIRTHDAY_FARMER' },
      create: { code: 'BIRTHDAY_FARMER', app: 'FARMER', ...text },
      update: { ...text, isActive: true },
    });
  });
  afterAll(async () => {
    if (saved) {
      const { title, message, isActive } = saved;
      await prisma.notificationTemplate.update({
        where: { code: 'BIRTHDAY_FARMER' },
        data: { title: title as Prisma.InputJsonValue, message: message as Prisma.InputJsonValue, isActive },
      });
    } else await prisma.notificationTemplate.delete({ where: { code: 'BIRTHDAY_FARMER' } });
    setPushDriver(null);
  });

  it('sends the §6.1 payload to every device of the recipient, in the farmer language, after storing the in-app item', async () => {
    const g = await farmer(w.village.id);
    await prisma.farmerProfile.update({ where: { id: g.id }, data: { language: 'mr' } });
    const android = await device(g.userId!);
    const ios = await device(g.userId!, 'FARMER', { platform: 'ios' });
    await device(g.userId!, 'DISTRIBUTOR'); // another app's token: not used
    const cap = capturePushes();
    try {
      await notify({
        template: 'BIRTHDAY_FARMER',
        userIds: [g.userId!],
        vars: { name: 'Sita' },
        deepLink: { screen: 'ACTIVITY_DETAILS', params: { activityId: 'pa_77' } },
      });
      await cap.settle();
    } finally {
      cap.restore();
    }
    const row = await prisma.notification.findFirstOrThrow({ where: { userId: g.userId!, type: 'BIRTHDAY_FARMER' } });
    const unread = await prisma.notification.count({ where: { userId: g.userId!, readAt: null } });
    expect(cap.sent.map((s) => s.target.token).sort()).toEqual([android, ios].sort());
    expect(cap.sent.map((s) => s.target.platform).sort()).toEqual(['android', 'ios']);
    for (const s of cap.sent) {
      expect(s.message).toEqual({
        notification: { title: 'वाढदिवसाच्या शुभेच्छा, Sita!', body: 'SCT कडून शुभेच्छा.' },
        data: {
          notificationId: row.id,
          type: 'BIRTHDAY_FARMER',
          appType: 'farmer',
          deepLink: '{"screen":"ACTIVITY_DETAILS","params":{"activityId":"pa_77"}}',
          createdAt: row.createdAt.toISOString(),
        },
        android: { priority: 'high', notification: { channel_id: 'sct_default' } },
        apns: { payload: { aps: { sound: 'default', badge: unread } } },
      });
      expect(Object.values(s.message.data).every((v) => typeof v === 'string')).toBe(true);
    }
  });

  it('English fallback, no deepLink key without a link; users without tokens and the ADMIN inbox get no push', async () => {
    const g = await farmer(w.village.id);
    const none = await farmer(w.village.id);
    await device(g.userId!);
    const admin = await createUser(null);
    const adminId = (await prisma.user.findFirstOrThrow({ where: { email: admin.user.email } })).id;
    await device(adminId); // even with a token, ADMIN templates are in-app only
    const cap = capturePushes();
    try {
      await notify({ template: 'BIRTHDAY_FARMER', userIds: [g.userId!, none.userId!], vars: { name: 'Ram' } });
      await notify({ template: 'REPORT_EXPORT_READY_ADMIN', userIds: [adminId], vars: { title: 'T', fileName: 'f.xlsx' } });
      await cap.settle();
    } finally {
      cap.restore();
    }
    expect(cap.users()).toEqual([g.userId]);
    expect(cap.sent[0]!.message.notification).toEqual({ title: 'Happy Birthday, Ram!', body: 'Best wishes from SCT.' });
    expect(cap.sent[0]!.message.data).not.toHaveProperty('deepLink');
    expect(await prisma.notification.count({ where: { userId: adminId, type: 'REPORT_EXPORT_READY_ADMIN' } })).toBe(1);
  });

  it('distributor and officer notifications go to that app’s tokens only', async () => {
    const u = await createUser(null);
    const userId = (await prisma.user.findFirstOrThrow({ where: { email: u.user.email } })).id;
    const dTok = await device(userId, 'DISTRIBUTOR');
    const oTok = await device(userId, 'OFFICER');
    await device(userId, 'FARMER');
    const cap = capturePushes();
    try {
      await notify({ template: 'DISTRIBUTOR_ACTIVATED', userIds: [userId], vars: { name: 'Asha', code: 'D-1' } });
      await notify({ template: 'TICKET_ROUTED_OFFICER', userIds: [userId], vars: { farmerName: 'Ram', ticketNo: 'T-1', type: 'Crop' } });
      await cap.settle();
    } finally {
      cap.restore();
    }
    expect(cap.sent.map((s) => [s.target.app, s.target.token, s.message.data.appType, s.message.data.type]).sort()).toEqual([
      ['DISTRIBUTOR', dTok, 'distributor', 'DISTRIBUTOR_ACTIVATED'],
      ['OFFICER', oTok, 'officer', 'TICKET_ROUTED_OFFICER'],
    ]);
  });

  it('skips tokens of ended sessions and deletes tokens the provider reports invalid', async () => {
    const g = await farmer(w.village.id);
    const familyId = randomUUID();
    await prisma.appSession.create({ data: { familyId, userId: g.userId!, app: 'FARMER', deviceId: 'old', endedAt: new Date() } });
    const ended = await device(g.userId!, 'FARMER', { sessionFamilyId: familyId });
    const dead = await device(g.userId!);
    const live = await device(g.userId!);
    const cap = capturePushes([dead]);
    try {
      await notify({ template: 'BIRTHDAY_FARMER', userIds: [g.userId!], vars: { name: 'A' } });
      await cap.settle();
    } finally {
      cap.restore();
    }
    expect(cap.sent.map((s) => s.target.token).sort()).toEqual([dead, live].sort());
    expect(cap.sent.map((s) => s.target.token)).not.toContain(ended);
    const left = await prisma.deviceToken.findMany({ where: { userId: g.userId! }, select: { fcmToken: true } });
    expect(left.map((t) => t.fcmToken).sort()).toEqual([ended, live].sort());
  });

  it('waits for the commit inside afterCommitPushes; a rolled-back transaction never pushes', async () => {
    const g = await farmer(w.village.id);
    await device(g.userId!);
    const cap = capturePushes();
    try {
      await afterCommitPushes(() =>
        prisma.$transaction(async (tx) => {
          await notify({ template: 'BIRTHDAY_FARMER', userIds: [g.userId!], vars: { name: 'A' } }, tx);
          await flushPushes();
          expect(cap.sent).toEqual([]);
        }),
      );
      await cap.settle();
      expect(cap.users()).toEqual([g.userId]);
      await expect(
        afterCommitPushes(() =>
          prisma.$transaction(async (tx) => {
            await notify({ template: 'BIRTHDAY_FARMER', userIds: [g.userId!], vars: { name: 'B' } }, tx);
            throw new Error('rolled back');
          }),
        ),
      ).rejects.toThrow('rolled back');
      await cap.settle();
      expect(cap.sent).toHaveLength(1);
    } finally {
      cap.restore();
    }
  });

  it('admin messages: per-recipient notificationId in NOTIFICATION_DETAILS, ANNOUNCEMENTS off → in-app only', async () => {
    const g = await farmer(w.village.id);
    const off = await farmer(w.village.id);
    await device(g.userId!);
    await device(off.userId!);
    await prisma.farmerNotificationPref.create({ data: { farmerId: off.id, key: 'ANNOUNCEMENTS', enabled: false } });
    const cap = capturePushes();
    try {
      const sent = await call('post', '/notifications', {
        app: 'FARMER',
        audience: { mode: 'SELECTED', profileIds: [g.id, off.id] },
        title: 'Rain alert',
        message: 'Heavy rain expected tomorrow.',
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      await cap.settle();
    } finally {
      cap.restore();
    }
    const row = await prisma.notification.findFirstOrThrow({ where: { userId: g.userId!, type: 'ADMIN_MESSAGE' } });
    expect(await prisma.notification.count({ where: { userId: off.userId!, type: 'ADMIN_MESSAGE' } })).toBe(1);
    expect(cap.users()).toEqual([g.userId]);
    expect(cap.sent[0]!.message.notification).toEqual({ title: 'Rain alert', body: 'Heavy rain expected tomorrow.' });
    expect(cap.sent[0]!.message.data).toMatchObject({ notificationId: row.id, type: 'ADMIN_MESSAGE', appType: 'farmer' });
    expect(JSON.parse(cap.sent[0]!.message.data.deepLink!)).toEqual({
      screen: 'NOTIFICATION_DETAILS',
      params: { campaignId: row.campaignId, notificationId: row.id },
    });
  });

  it('a failing push provider never fails the request or removes the in-app item', async () => {
    const g = await farmer(w.village.id);
    await device(g.userId!);
    setPushDriver({
      name: 'broken',
      send: async () => {
        throw new Error('provider down');
      },
    });
    try {
      const sent = await call('post', '/notifications', {
        app: 'FARMER',
        audience: { mode: 'SELECTED', profileIds: [g.id] },
        title: 'Rain alert',
        message: 'Heavy rain expected tomorrow.',
      });
      expect(sent.status).toBe(201);
      expect(await notify({ template: 'BIRTHDAY_FARMER', userIds: [g.userId!], vars: { name: 'A' } })).toBe(1);
      await flushPushes();
    } finally {
      setPushDriver(null);
    }
    expect(await prisma.notification.count({ where: { userId: g.userId!, type: { in: ['ADMIN_MESSAGE', 'BIRTHDAY_FARMER'] } } })).toBe(2);
    expect(await prisma.deviceToken.count({ where: { userId: g.userId! } })).toBe(1);
  });
});
