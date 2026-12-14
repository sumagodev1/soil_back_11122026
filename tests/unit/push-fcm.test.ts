import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fcmPush, isInvalidToken, pushPayload, type PushSend } from '../../src/modules/notifications/push';

/** FCM HTTP v1 driver with a fake fetch: OAuth JWT, token cache, per-token results, invalid-token detection. */

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const cfg = { projectId: 'sct-test', clientEmail: 'push@sct-test.iam.gserviceaccount.com', privateKey, timeoutMs: 1000 };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fcmError = (status: number, fcmStatus: string, message: string, errorCode = fcmStatus) =>
  json(status, {
    error: {
      code: status,
      status: fcmStatus,
      message,
      details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }],
    },
  });

function fakeFetch(answers: Record<string, () => Response>, opts: { unauthorizedOnce?: boolean } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  let tokens = 0;
  let rejected = false;
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url === 'https://oauth2.googleapis.com/token') return json(200, { access_token: `at-${++tokens}`, expires_in: 3600 });
    if (opts.unauthorizedOnce && !rejected) {
      rejected = true;
      return json(401, { error: { code: 401, status: 'UNAUTHENTICATED', message: 'expired' } });
    }
    const body = JSON.parse(String(init?.body)) as { message: { token: string } };
    return (answers[body.message.token] ?? (() => json(200, { name: 'projects/sct-test/messages/1' })))();
  }) as typeof fetch;
  return { fn, calls, tokenRequests: () => calls.filter((c) => c.url.includes('oauth2')).length };
}

const item = {
  userId: 'u1',
  notificationId: 'n1',
  type: 'ACTIVITY_REMINDER_TOMORROW',
  title: 'Activity Due Tomorrow',
  message: 'Spraying tomorrow',
  translations: { mr: { title: 'उद्या काम', message: 'उद्या फवारणी' } },
  deepLink: { screen: 'ACTIVITY_DETAILS', params: { activityId: 'pa_77' } },
  createdAt: new Date('2026-12-09T01:30:00Z'),
};
const send = (token: string): PushSend => ({
  target: { app: 'FARMER', userId: 'u1', token, platform: 'android' },
  message: pushPayload('FARMER', item, 'en', 3),
});

describe('FCM HTTP v1 push driver', () => {
  it('signs a service-account JWT, caches the OAuth token and posts one message per token', async () => {
    const f = fakeFetch({});
    const driver = fcmPush(cfg, f.fn);
    expect(await driver.send([send('t1'), send('t2')])).toEqual({ invalidTokens: [] });
    expect(await driver.send([send('t3')])).toEqual({ invalidTokens: [] });
    expect(f.tokenRequests()).toBe(1);

    const oauth = f.calls.find((c) => c.url.includes('oauth2'))!;
    const form = new URLSearchParams(String(oauth.init.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [head, claims, sig] = form.get('assertion')!.split('.');
    expect(JSON.parse(Buffer.from(head!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({
      iss: cfg.clientEmail,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
    });
    expect(createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(publicKey, Buffer.from(sig!, 'base64url'))).toBe(true);

    const msgs = f.calls.filter((c) => c.url.includes('fcm.googleapis.com'));
    expect(msgs.map((c) => c.url)).toEqual(Array(3).fill('https://fcm.googleapis.com/v1/projects/sct-test/messages:send'));
    expect((msgs[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer at-1');
    expect(JSON.parse(String(msgs[0]!.init.body))).toEqual({
      message: {
        token: 't1',
        notification: { title: 'Activity Due Tomorrow', body: 'Spraying tomorrow' },
        data: {
          notificationId: 'n1',
          type: 'ACTIVITY_REMINDER_TOMORROW',
          appType: 'farmer',
          deepLink: '{"screen":"ACTIVITY_DETAILS","params":{"activityId":"pa_77"}}',
          createdAt: '2026-12-09T01:30:00.000Z',
        },
        android: { priority: 'high', notification: { channel_id: 'sct_default' } },
        apns: { payload: { aps: { sound: 'default', badge: 3 } } },
      },
    });
  });

  it('reports UNREGISTERED and invalid-token INVALID_ARGUMENT tokens; keeps tokens of other failures', async () => {
    const f = fakeFetch({
      gone: () => fcmError(404, 'NOT_FOUND', 'Requested entity was not found.', 'UNREGISTERED'),
      bad: () => fcmError(400, 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token'),
      payload: () => fcmError(400, 'INVALID_ARGUMENT', "Invalid value at 'message.data[0].value'"),
      busy: () => fcmError(503, 'UNAVAILABLE', 'try later'),
    });
    const r = await fcmPush(cfg, f.fn).send(['ok', 'gone', 'bad', 'payload', 'busy'].map(send));
    expect(r.invalidTokens.sort()).toEqual(['bad', 'gone']);
  });

  it('gets a new OAuth token once when FCM answers 401', async () => {
    const f = fakeFetch({}, { unauthorizedOnce: true });
    expect(await fcmPush(cfg, f.fn).send([send('t1')])).toEqual({ invalidTokens: [] });
    expect(f.tokenRequests()).toBe(2);
    const msgs = f.calls.filter((c) => c.url.includes('fcm.googleapis.com'));
    expect(msgs.map((c) => (c.init.headers as Record<string, string>).Authorization)).toEqual(['Bearer at-1', 'Bearer at-2']);
  });

  it('a failing OAuth exchange throws (logged by the engine)', async () => {
    const fn = (async () => json(400, { error: 'invalid_grant' })) as typeof fetch;
    await expect(fcmPush(cfg, fn).send([send('t1')])).rejects.toThrow(/OAuth/);
  });
});

describe('push payload and invalid-token rule', () => {
  it('uses the translation of the user language, English otherwise; data values are strings', () => {
    const mr = pushPayload('FARMER', item, 'mr', 0);
    expect(mr.notification).toEqual({ title: 'उद्या काम', body: 'उद्या फवारणी' });
    expect(pushPayload('FARMER', item, 'hi', 0).notification).toEqual({ title: 'Activity Due Tomorrow', body: 'Spraying tomorrow' });
    const plain = pushPayload('OFFICER', { ...item, notificationId: null, deepLink: null }, 'en', 0);
    expect(plain.data).toEqual({ type: 'ACTIVITY_REMINDER_TOMORROW', appType: 'officer', createdAt: '2026-12-09T01:30:00.000Z' });
  });

  it('isInvalidToken', () => {
    expect(isInvalidToken(undefined)).toBe(false);
    expect(isInvalidToken({ status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] })).toBe(true);
    expect(isInvalidToken({ status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token' })).toBe(
      true,
    );
    expect(isInvalidToken({ status: 'INVALID_ARGUMENT', message: "Invalid value at 'message.android.priority'" })).toBe(false);
    expect(isInvalidToken({ status: 'UNAVAILABLE' })).toBe(false);
  });
});
