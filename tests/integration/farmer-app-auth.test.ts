import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import { day, mobile, notes, ok, setting } from '../helpers/meetings';
import { distributor, fieldWorld as baseFieldWorld, officer, upload, type FieldWorld } from '../helpers/tasks';
import { setOtpSender, type OtpMessage } from '../../src/modules/app-auth/app-auth.sms';
import { anonymiseDeletedFarmers } from '../../src/modules/app-auth/app-auth.jobs';
import { OTHER_VILLAGE_PLACEHOLDER, VILLAGE_REQUIRED } from '../../src/modules/app-auth/registration.service';
import { MOBILE_CHANGE_ADMIN_ONLY } from '../../src/modules/app-auth/account.service';
import { MOBILE_IN_USE } from '../../src/modules/app-auth/app-auth.accounts';

/**
 * Farmer App API group "auth": OTP login (A1–A5), device token (A6), registration (F1.1–F1.3), mobile change
 * (F2.8/F2.9) and account deletion (F2.19/F2.20). OTPs are captured with setOtpSender.
 */
const sms: OtpMessage[] = [];
beforeAll(() => setOtpSender({ send: async (m) => void sms.push(m) }));
afterAll(() => setOtpSender(null));

// The products test allows at most 50 active tiers: retire every tier this file creates when done.
const tierIds: string[] = [];
async function fieldWorld() {
  const w = await baseFieldWorld();
  tierIds.push(w.tier.id);
  return w;
}
afterAll(async () => {
  if (tierIds.length) await prisma.tier.updateMany({ where: { id: { in: tierIds } }, data: { isActive: false } });
});

const lastSms = (to: string) => [...sms].reverse().find((m) => m.mobile === to);
const smsCount = (to: string) => sms.filter((m) => m.mobile === to).length;
const H = (device = 'device-1') => ({ 'X-App-Type': 'farmer', 'X-Device-Id': device, 'X-Platform': 'android', 'X-App-Version': '1.0.0' });
const wrongOf = (otp: string) => (otp === '000000' ? '111111' : '000000');

/** Moves every OTP of a mobile back in time (past the resend wait and, by default, out of the 30-minute window). */
const ageOtps = (m: string, seconds = 31 * 60) =>
  prisma.$executeRaw`UPDATE sct_otp_requests SET created_at = created_at - make_interval(secs => ${seconds}::int) WHERE mobile = ${m}`;

const requestOtp = (m: string, headers: Record<string, string> = H()) =>
  api().post(`${P}/auth/otp/request`).set(headers).send({ mobile: m });
const verify = (body: Record<string, unknown>, headers: Record<string, string> = H()) =>
  api().post(`${P}/auth/otp/verify`).set(headers).send(body);

interface AppLogin {
  token: string;
  refreshToken: string;
  userId: string;
  data: Record<string, unknown> & { nextScreen: string; user: { id: string; name: string | null; language: string | null } };
}
/** A full OTP login (A1 + A3). */
async function appLogin(m: string, device = 'device-1', extra: Record<string, unknown> = {}): Promise<AppLogin> {
  await ageOtps(m);
  const r = await requestOtp(m, H(device));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const v = await verify({ otpRequestId: r.body.data.otpRequestId, mobile: m, otp: lastSms(m)!.otp, ...extra }, H(device));
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  return { token: v.body.data.accessToken, refreshToken: v.body.data.refreshToken, userId: v.body.data.user.id, data: v.body.data };
}
const sessionOf = (l: AppLogin): Session => ({ token: l.token, cookie: '', user: { id: l.userId, email: '', username: '' } });
const as = (token: string) => ({
  get: (path: string) => api().get(`${P}${path}`).set(bearer(token)),
  post: (path: string, body: unknown = {}) =>
    api()
      .post(`${P}${path}`)
      .set(bearer(token))
      .send(body as object),
  put: (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    api()
      .put(`${P}${path}`)
      .set(bearer(token))
      .set(headers)
      .send(body as object),
  delete: (path: string, body: unknown = {}) =>
    api()
      .delete(`${P}${path}`)
      .set(bearer(token))
      .send(body as object),
});
const refresh = (refreshToken: string) => api().post(`${P}/auth/token/refresh`).send({ refreshToken });

/** A manual (staff-added) farmer, no user. */
async function manualFarmer(w: FieldWorld, m = mobile()) {
  const f = await ok('/farmers', { firstName: 'Sita', lastName: `M${uid()}`, mobile: m, villageId: w.village.id });
  return { id: f.id, code: f.code as string, mobile: m };
}

/** An ACTIVE, approved distributor at a tier that may have farmers. */
async function approvedDistributor(w: FieldWorld) {
  const d = await distributor(w);
  await prisma.distributorProfile.update({ where: { id: d.id }, data: { verificationStatus: 'APPROVED' } });
  return d;
}

function registration(w: FieldWorld, extra: Record<string, unknown> = {}) {
  return {
    farmerName: 'Ramesh Ganpat Patil',
    dateOfBirth: '1985-06-15',
    isWhatsappNumber: true,
    countryId: 'IN',
    stateId: w.state.id,
    districtId: w.district.id,
    talukaId: w.taluka.id,
    villageId: w.village.id,
    addressLandmark: 'Near the temple',
    farmLocation: { latitude: 18.5204303, longitude: 73.8567437, address: 'Gat No. 12' },
    officerId: null,
    distributorId: null,
    consentAccepted: true,
    ...extra,
  };
}

/** `w`: the main world (no officers in w.district). `mw`: never gets officers or distributors (registeredFarmer). */
let w: FieldWorld;
let mw: FieldWorld;
beforeAll(async () => {
  w = await fieldWorld();
  mw = await fieldWorld();
  await prisma.tier.update({ where: { id: w.tier.id }, data: { canAddFarmers: true } });
});

describe('A1 Request OTP', () => {
  it('validates the mobile, X-App-Type and country code', async () => {
    const bad = await requestOtp('12345');
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0]).toEqual({ field: 'body.mobile', message: 'Enter a valid 10-digit mobile number.' });
    const noApp = await api().post(`${P}/auth/otp/request`).send({ mobile: mobile() });
    expect(noApp.status).toBe(422);
    expect(noApp.body.error.details[0].field).toBe('headers.x-app-type');
    const officerApp = await requestOtp(mobile(), { ...H(), 'X-App-Type': 'Officer' });
    expect(officerApp.status).toBe(403);
    expect(officerApp.body.error.code).toBe('ACCOUNT_NOT_REGISTERED');
    const uk = await api().post(`${P}/auth/otp/request`).set(H()).send({ countryCode: '+44', mobile: mobile() });
    expect(uk.status).toBe(422);
    expect(uk.body.error.details[0]).toEqual({ field: 'body.countryCode', message: 'This country code is not supported.' });
  });

  it("refuses an officer's number (409) and a suspended farmer (403 ACCOUNT_INACTIVE)", async () => {
    const o = await officer([w.district2.id], { login: false });
    const om = (await prisma.officerProfile.findUniqueOrThrow({ where: { id: o.id } })).mobile;
    const taken = await requestOtp(om);
    expect(taken.status).toBe(409);
    expect(taken.body.error.message).toBe('This number is already registered with another account.');
    const f = await manualFarmer(w);
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { status: 'SUSPENDED' } });
    const off = await requestOtp(f.mobile);
    expect(off.status).toBe(403);
    expect(off.body.error).toMatchObject({ code: 'ACCOUNT_INACTIVE', message: 'Your account is inactive. Please contact SCT support.' });
  });

  it('sends a 6-digit OTP (never in the response); a repeat within 30 s returns the same request', async () => {
    const m = mobile();
    const r = await requestOtp(m);
    expect(r.status).toBe(200);
    expect(r.body.message).toBe('OTP sent.');
    expect(r.body.data).toMatchObject({ otpLength: 6, expiresInSec: 300, resendAfterSec: 30 });
    expect(r.body.data.devOtp).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain(lastSms(m)!.otp);
    expect(lastSms(m)!.otp).toMatch(/^\d{6}$/);
    const row = await prisma.otpRequest.findUniqueOrThrow({ where: { id: r.body.data.otpRequestId } });
    expect(row.otpHash).not.toContain(lastSms(m)!.otp);
    const again = await requestOtp(`+91${m}`);
    expect(again.status).toBe(200);
    expect(again.body.data.otpRequestId).toBe(r.body.data.otpRequestId);
    expect(again.body.data.resendAfterSec).toBeLessThanOrEqual(30);
    expect(smsCount(m)).toBe(1);
  });
});

describe('A2 Resend OTP', () => {
  it('409 within the wait; a new id invalidates the old one; the 4th resend in the window blocks (429)', async () => {
    const m = mobile();
    const first = (await requestOtp(m)).body.data.otpRequestId as string;
    const early = await api().post(`${P}/auth/otp/resend`).set(H()).send({ otpRequestId: first, mobile: m });
    expect(early.status).toBe(409);
    expect(early.body.error.message).toMatch(/^Please wait \d+ seconds before requesting a new OTP\.$/);
    expect(early.body.error.details[0].field).toBe('retryAfterSec');
    expect(early.headers['retry-after']).toBeDefined();
    const oldOtp = lastSms(m)!.otp;

    const otherMobile = await api().post(`${P}/auth/otp/resend`).set(H()).send({ otpRequestId: first, mobile: mobile() });
    expect(otherMobile.status).toBe(422);
    expect(otherMobile.body.error.details[0]).toEqual({ field: 'body.otpRequestId', message: 'OTP expired. Please resend.' });

    await ageOtps(m, 31);
    const second = await api().post(`${P}/auth/otp/resend`).set(H()).send({ otpRequestId: first, mobile: m });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.data.otpRequestId).not.toBe(first);
    expect(await prisma.otpRequest.findUniqueOrThrow({ where: { id: second.body.data.otpRequestId } })).toMatchObject({ isResend: true });
    const stale = await verify({ otpRequestId: first, mobile: m, otp: oldOtp });
    expect(stale.status).toBe(422);
    expect(stale.body.error.message).toBe('OTP expired. Please resend.');

    let id = second.body.data.otpRequestId as string;
    for (let i = 0; i < 2; i++) {
      await ageOtps(m, 31);
      const r = await api().post(`${P}/auth/otp/resend`).set(H()).send({ otpRequestId: id, mobile: m });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      id = r.body.data.otpRequestId;
    }
    await ageOtps(m, 31);
    const blocked = await api().post(`${P}/auth/otp/resend`).set(H()).send({ otpRequestId: id, mobile: m });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatchObject({ code: 'OTP_BLOCKED', message: 'Too many attempts. Please try again after 15 minutes.' });
    expect(blocked.body.error.details).toContainEqual({ field: 'retryAfterSec', message: '900' });
    expect(blocked.headers['retry-after']).toBe('900');
    expect((await requestOtp(m)).status).toBe(429);
  });
});

describe('A3 Verify OTP', () => {
  it('wrong OTP counts down; the 5th wrong blocks the number', async () => {
    const m = mobile();
    const id = (await requestOtp(m)).body.data.otpRequestId as string;
    const wrong = wrongOf(lastSms(m)!.otp);
    const first = await verify({ otpRequestId: id, mobile: m, otp: wrong });
    expect(first.status).toBe(422);
    expect(first.body.error.message).toBe('Incorrect OTP. 4 attempts left.');
    expect(first.body.error.details).toContainEqual({ field: 'attemptsLeft', message: '4' });
    for (const left of [3, 2, 1])
      expect((await verify({ otpRequestId: id, mobile: m, otp: wrong })).body.error.details).toContainEqual({
        field: 'attemptsLeft',
        message: String(left),
      });
    const fifth = await verify({ otpRequestId: id, mobile: m, otp: wrong });
    expect(fifth.status).toBe(429);
    expect(fifth.body.error.code).toBe('OTP_BLOCKED');
    expect((await verify({ otpRequestId: id, mobile: m, otp: lastSms(m)!.otp })).status).toBe(429);
    expect((await requestOtp(m)).status).toBe(429);
  });

  it('needs X-Device-Id; an expired OTP gives 422', async () => {
    const m = mobile();
    const id = (await requestOtp(m)).body.data.otpRequestId as string;
    const noDevice = await verify({ otpRequestId: id, mobile: m, otp: lastSms(m)!.otp }, { 'X-App-Type': 'farmer' });
    expect(noDevice.status).toBe(422);
    expect(noDevice.body.error.details[0].field).toBe('headers.x-device-id');
    await prisma.otpRequest.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await verify({ otpRequestId: id, mobile: m, otp: lastSms(m)!.otp });
    expect(expired.status).toBe(422);
    expect(expired.body.error.details[0]).toEqual({ field: 'body.otp', message: 'OTP expired. Please resend.' });
  });

  it('a new mobile gets a FARMER user and the registration form; the OTP works once', async () => {
    const m = mobile();
    const id = (await requestOtp(m)).body.data.otpRequestId as string;
    const otp = lastSms(m)!.otp;
    const v = await verify({ otpRequestId: id, mobile: m, otp, language: 'mr', fcmToken: `fcm-${uid()}` });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.message).toBe('Login successful.');
    expect(v.body.data).toMatchObject({
      tokenType: 'Bearer',
      nextScreen: 'REGISTRATION_FORM',
      user: { appType: 'farmer', name: null, language: 'mr' },
      profileStatus: null,
      rejectionRemarks: null,
    });
    const userId = v.body.data.user.id as string;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { roles: { include: { role: true } } } });
    expect(user.roles.map((r) => r.role.code)).toEqual(['FARMER']);
    expect(user.email).toMatch(/@users\.sct\.invalid$/);
    expect(await prisma.appAccount.findUnique({ where: { app_mobile: { app: 'FARMER', mobile: m } } })).toMatchObject({
      userId,
      language: 'mr',
    });
    expect(await prisma.deviceToken.findUnique({ where: { app_deviceId: { app: 'FARMER', deviceId: 'device-1' } } })).toMatchObject({
      userId,
    });
    expect(await prisma.appSession.findFirstOrThrow({ where: { userId } })).toMatchObject({
      app: 'FARMER',
      deviceId: 'device-1',
      platform: 'android',
      appVersion: '1.0.0',
    });
    const reused = await verify({ otpRequestId: id, mobile: m, otp });
    expect(reused.status).toBe(422);
    expect(reused.body.error.message).toBe('OTP expired. Please resend.');

    const t = v.body.data.accessToken as string;
    expect((await as(t).get('/me')).status).toBe(200);
    const farms = await as(t).get('/farmer/farms');
    expect(farms.status).toBe(403);
  });

  it("a staff-added farmer goes to the dashboard and is linked; a distributor's user is refused (409 MOBILE_IN_USE)", async () => {
    const f = await manualFarmer(w);
    const login = await appLogin(f.mobile);
    expect(login.data.nextScreen).toBe('DASHBOARD');
    const profile = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } });
    expect(profile.userId).toBe(login.userId);
    expect(profile.source).toBe('MANUAL');
    expect(login.data.user.name).toBe(`${profile.firstName} ${profile.lastName}`);
    expect(await prisma.auditLog.count({ where: { action: 'FARMER_USER_LINKED', entityId: f.id } })).toBe(1);
    expect((await as(login.token).get('/farmer/farms')).status).toBe(200);

    // The Distributor's user never gets FARMER (its farmer-app token would carry the Distributor's permissions).
    const d = await distributor(w);
    const dm = (await prisma.distributorProfile.findUniqueOrThrow({ where: { id: d.id } })).mobile;
    await ageOtps(dm);
    const refused = await requestOtp(dm);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'MOBILE_IN_USE', message: MOBILE_IN_USE });
    expect(lastSms(dm)).toBeUndefined();
    const roles = await prisma.userRole.findMany({ where: { userId: d.userId! }, include: { role: true } });
    expect(roles.map((r) => r.role.code)).toEqual(['DISTRIBUTOR']);
    expect(await prisma.appAccount.count({ where: { userId: d.userId! } })).toBe(0);
  });

  it('MOBILE_IN_USE: a role added between A1 and A3, or a farmer profile linked to a staff user; a FARMER-only user goes on', async () => {
    // A FARMER-only user (the usual app login) keeps logging in.
    const m = mobile();
    const first = await appLogin(m, 'device-miu');
    const again = await appLogin(m, 'device-miu');
    expect(again.userId).toBe(first.userId);

    // The same user gets an admin role after A1: A3 refuses (no session is created); A1 refuses from then on.
    await ageOtps(m);
    const r = await requestOtp(m, H('device-miu'));
    expect(r.status).toBe(200);
    const viewer = await prisma.role.findUniqueOrThrow({ where: { code: 'VIEWER' } });
    await prisma.userRole.create({ data: { userId: first.userId, roleId: viewer.id } });
    try {
      const v = await verify({ otpRequestId: r.body.data.otpRequestId, mobile: m, otp: lastSms(m)!.otp }, H('device-miu'));
      expect(v.status).toBe(409);
      expect(v.body.error).toMatchObject({ code: 'MOBILE_IN_USE', message: MOBILE_IN_USE });
      expect(await prisma.appSession.count({ where: { userId: first.userId, endedAt: null } })).toBe(1);
      await ageOtps(m);
      const a1 = await requestOtp(m, H('device-miu'));
      expect(a1.status).toBe(409);
      expect(a1.body.error.code).toBe('MOBILE_IN_USE');
    } finally {
      await prisma.userRole.delete({ where: { userId_roleId: { userId: first.userId, roleId: viewer.id } } });
    }

    // A staff-added farmer whose profile was linked to an admin user: refused, the admin user gets no FARMER.
    const admin = await createUser(null, { roleIds: [viewer.id] });
    const f = await manualFarmer(w);
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { userId: admin.user.id } });
    const staff = await requestOtp(f.mobile);
    expect(staff.status).toBe(409);
    expect(staff.body.error.code).toBe('MOBILE_IN_USE');
    const codes = (await prisma.userRole.findMany({ where: { userId: admin.user.id }, include: { role: true } })).map((x) => x.role.code);
    expect(codes).toEqual(['VIEWER']);
  });

  it('one session per device: a second login on the device ends the first', async () => {
    const m = mobile();
    const a = await appLogin(m, 'device-x');
    const b = await appLogin(m, 'device-x');
    expect(b.userId).toBe(a.userId);
    expect((await as(a.token).get('/me')).status).toBe(401);
    const r = await refresh(a.refreshToken);
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('SESSION_REVOKED');
    expect((await as(b.token).get('/me')).status).toBe(200);
  });
});

describe('Registration form APIs before the profile exists (F1.3)', () => {
  it('pickers, geocode and photo presign work; profile-only common APIs stay closed', async () => {
    const l = await appLogin(mobile());
    expect(l.data.nextScreen).toBe('REGISTRATION_FORM');
    const app = (path: string) => as(l.token).get(path).set('X-App-Type', 'farmer');
    const countries = await app('/common/masters/countries');
    expect(countries.status, JSON.stringify(countries.body)).toBe(200);
    const countryId = countries.body.data[0].id;
    for (const path of [`/common/masters/states?countryId=${countryId}`, '/common/masters/land-units', '/common/masters/crops']) {
      const r = await app(path);
      expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(200);
    }
    const presign = await as(l.token)
      .post('/common/uploads/presign', { purpose: 'FARMER_PHOTO', fileName: 'me.jpg', mimeType: 'image/jpeg', sizeBytes: 1000 })
      .set('X-App-Type', 'farmer');
    expect(presign.status, JSON.stringify(presign.body)).toBe(200);
    for (const path of ['/common/notifications', '/common/notifications/unread-count']) {
      const r = await app(path);
      expect(r.status, path).toBe(403);
    }
  });
});

describe('A4 Refresh', () => {
  it('rotates; reusing the old token ends the session', async () => {
    const l = await appLogin(mobile());
    const r = await api().post(`${P}/auth/token/refresh`).set({ 'X-App-Version': '1.1.0' }).send({ refreshToken: l.refreshToken });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ nextScreen: 'REGISTRATION_FORM', user: { id: l.userId } });
    expect(r.body.data.refreshToken).not.toBe(l.refreshToken);
    expect((await as(r.body.data.accessToken).get('/me')).status).toBe(200);
    expect((await prisma.appSession.findFirstOrThrow({ where: { userId: l.userId } })).appVersion).toBe('1.1.0');
    const reuse = await refresh(l.refreshToken);
    expect(reuse.status).toBe(401);
    expect(reuse.body.error).toMatchObject({ code: 'UNAUTHORIZED', message: 'Please log in again.' });
    expect((await refresh(r.body.data.refreshToken)).status).toBe(401);
    expect((await as(r.body.data.accessToken).get('/me')).status).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: 'AUTH_TOKEN_REUSE_DETECTED', actorId: l.userId } })).toBe(1);
  });

  it('refuses web sessions, unknown tokens and suspended farmers', async () => {
    const web = await createUser(null);
    const raw = decodeURIComponent(web.cookie.split('=')[1]!);
    const r = await refresh(raw);
    expect(r.status).toBe(401);
    expect(r.body.error.message).toBe('Please log in again.');
    expect((await refresh('not-a-token')).status).toBe(401);
    expect((await api().post(`${P}/auth/token/refresh`).send({})).status).toBe(422);

    const f = await manualFarmer(w);
    const l = await appLogin(f.mobile);
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { status: 'SUSPENDED' } });
    const off = await refresh(l.refreshToken);
    expect(off.status).toBe(401);
    expect(off.body.error).toMatchObject({ code: 'SESSION_REVOKED', message: 'Your account is inactive. Please contact SCT support.' });
  });
});

describe('A5 Logout', () => {
  it('POST /auth/logout with the app body ends the session and removes the device token', async () => {
    const l = await appLogin(mobile(), 'device-logout', { fcmToken: `fcm-${uid()}` });
    expect(await prisma.deviceToken.count({ where: { deviceId: 'device-logout', userId: l.userId } })).toBe(1);
    const r = await api().post(`${P}/auth/logout`).send({ refreshToken: l.refreshToken, deviceId: 'device-logout' });
    expect(r.status).toBe(200);
    expect(r.body.message).toBe('Logged out successfully.');
    expect(r.body.data).toBeNull();
    expect((await as(l.token).get('/me')).status).toBe(401);
    expect(await prisma.deviceToken.count({ where: { deviceId: 'device-logout', userId: l.userId } })).toBe(0);
    expect((await prisma.appSession.findFirstOrThrow({ where: { userId: l.userId } })).endReason).toBe('LOGOUT');
    expect((await api().post(`${P}/auth/logout`).send({ refreshToken: l.refreshToken })).status).toBe(200);
  });

  it('the admin cookie logout still works; /auth/app/logout needs refreshToken; Bearer fallback', async () => {
    const web = await createUser(null);
    const out = await api().post(`${P}/auth/logout`).set('Cookie', web.cookie);
    expect(out.status).toBe(200);
    expect(out.body.message).toBe('Logged out');
    expect((await api().post(`${P}/auth/refresh`).set('Cookie', web.cookie)).status).toBe(401);
    expect((await api().post(`${P}/auth/logout`)).status).toBe(200);

    const missing = await api().post(`${P}/auth/app/logout`).send({});
    expect(missing.status).toBe(422);
    const l = await appLogin(mobile(), 'device-bearer');
    const viaBearer = await api().post(`${P}/auth/app/logout`).set(bearer(l.token)).send({ refreshToken: 'unknown-token' });
    expect(viaBearer.status).toBe(200);
    expect((await as(l.token).get('/me')).status).toBe(401);
  });
});

describe('A6 Device token', () => {
  it('upserts by device; the same token on another install moves; web sessions are refused', async () => {
    const a = await appLogin(mobile(), 'device-a6');
    const save = (token: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      as(token).put('/common/device-token', body, headers);
    const fcm = `fcm-${uid()}`;
    const r = await save(a.token, { fcmToken: fcm, platform: 'android', appVersion: '1.0.0' }, { 'X-Device-Id': 'device-a6' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ registered: true });
    const fcm2 = `fcm-${uid()}`;
    expect((await save(a.token, { fcmToken: fcm2, platform: 'ios', deviceId: 'device-a6' })).status).toBe(200);
    const rows = await prisma.deviceToken.findMany({ where: { deviceId: 'device-a6' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ fcmToken: fcm2, platform: 'ios', userId: a.userId });

    const b = await appLogin(mobile(), 'device-a6b');
    expect((await save(b.token, { fcmToken: fcm2, platform: 'android', deviceId: 'device-a6b' })).status).toBe(200);
    expect(await prisma.deviceToken.count({ where: { fcmToken: fcm2 } })).toBe(1);
    expect(await prisma.deviceToken.count({ where: { deviceId: 'device-a6' } })).toBe(0);

    const noDevice = await save(b.token, { fcmToken: fcm, platform: 'android' });
    expect(noDevice.status).toBe(422);
    expect(noDevice.body.error.details[0].field).toBe('body.deviceId');
    const web = await createUser(null);
    const refused = await save(web.token, { fcmToken: fcm, platform: 'android', deviceId: 'web' });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe('Device tokens can be saved only from the mobile apps.');
  });
});

describe('F1.1 / F1.2 registration pickers', () => {
  it('lists ACTIVE officers covering the District, with search and pages', async () => {
    const lw = await fieldWorld();
    const l = await appLogin(mobile());
    const o1 = await officer([lw.district.id], { name: 'Anil', login: false });
    const o2 = await officer([lw.district.id], { name: 'Bharat', login: false });
    await officer([lw.district2.id], { name: 'Chetan', login: false });
    const o4 = await officer([lw.district.id], { name: 'Dinesh', login: false });
    await prisma.officerProfile.update({ where: { id: o4.id }, data: { status: 'SUSPENDED' } });
    const r = await as(l.token).get(`/farmer/registration/officers?districtId=${lw.district.id}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.map((o: { id: string }) => o.id)).toEqual([o1.id, o2.id]);
    expect(r.body.data[0]).toEqual({ id: o1.id, name: o1.name, officialContact: null });
    expect(r.body.meta).toMatchObject({ page: 1, limit: 20, total: 2 });
    const page = await as(l.token).get(`/farmer/registration/officers?districtId=${lw.district.id}&limit=1&page=2`);
    expect(page.body.data.map((o: { id: string }) => o.id)).toEqual([o2.id]);
    const found = await as(l.token).get(`/farmer/registration/officers?districtId=${lw.district.id}&search=bhar`);
    expect(found.body.data.map((o: { id: string }) => o.id)).toEqual([o2.id]);
    await setting('farmer.showOfficerContact', true);
    const shown = await as(l.token).get(`/farmer/registration/officers?districtId=${lw.district.id}&search=anil`);
    expect(shown.body.data[0].officialContact).toMatch(/^\+91[6-9]\d{9}$/);
    await setting('farmer.showOfficerContact', false);

    const unknown = await as(l.token).get(`/farmer/registration/officers?districtId=${randomUUID()}`);
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.details[0]).toEqual({ field: 'query.districtId', message: 'Choose a District from the list' });
    expect((await as(l.token).get(`/farmer/registration/officers?districtId=${lw.taluka.id}`)).status).toBe(422);
    const admin = await createUser(null);
    const notFarmer = await as(admin.token).get(`/farmer/registration/officers?districtId=${lw.district.id}`);
    expect(notFarmer.status).toBe(403);
    expect(notFarmer.body.error.message).toBe('This API is for farmers only');
  });

  it('lists ACTIVE, approved distributors of farmer tiers covering the Taluka / Village', async () => {
    const lw = await fieldWorld();
    await prisma.tier.update({ where: { id: lw.tier.id }, data: { canAddFarmers: true } });
    const l = await appLogin(mobile());
    const good = await approvedDistributor(lw);
    const villageOnly = await approvedDistributor(lw);
    await prisma.distributorArea.deleteMany({ where: { distributorId: villageOnly.id } });
    await prisma.distributorArea.create({ data: { distributorId: villageOnly.id, locationId: lw.village.id } });
    await distributor(lw, { login: false }); // not approved
    const suspended = await approvedDistributor(lw);
    await prisma.distributorProfile.update({ where: { id: suspended.id }, data: { accountStatus: 'SUSPENDED' } });
    const noFarmers = await ok('/tiers', { code: `NF_${uid().toUpperCase()}`, name: `NoFarmers ${uid()}`, areaLevel: 'DISTRICT' });
    tierIds.push(noFarmers.id);
    const other = await approvedDistributor(lw);
    await prisma.distributorProfile.update({ where: { id: other.id }, data: { tierId: noFarmers.id } });
    await prisma.distributorProfile.update({ where: { id: good.id }, data: { villageId: lw.village.id } });

    const byTaluka = await as(l.token).get(`/farmer/registration/distributors?talukaId=${lw.taluka.id}`);
    expect(byTaluka.status, JSON.stringify(byTaluka.body)).toBe(200);
    expect(byTaluka.body.data).toEqual([{ id: good.id, name: 'Sunil More', firmName: good.businessName, town: lw.village.name }]);
    const byVillage = await as(l.token).get(`/farmer/registration/distributors?talukaId=${lw.taluka.id}&villageId=${lw.village.id}`);
    expect(byVillage.body.data.map((d: { id: string }) => d.id).sort()).toEqual([good.id, villageOnly.id].sort());
    expect(byVillage.body.meta.total).toBe(2);
    const search = await as(l.token).get(
      `/farmer/registration/distributors?talukaId=${lw.taluka.id}&villageId=${lw.village.id}&search=${encodeURIComponent(villageOnly.businessName)}`,
    );
    expect(search.body.data.map((d: { id: string }) => d.id)).toEqual([villageOnly.id]);
    expect((await as(l.token).get(`/farmer/registration/distributors?talukaId=${lw.district.id}`)).status).toBe(422);
    const wrongVillage = await as(l.token).get(`/farmer/registration/distributors?talukaId=${lw.taluka.id}&villageId=${w.village.id}`);
    expect(wrongVillage.status).toBe(422);
    expect(wrongVillage.body.error.details[0].field).toBe('query.villageId');
  });
});

describe('F1.3 Complete registration', () => {
  it('validates the form (422 with field details)', async () => {
    const rw = await fieldWorld();
    await prisma.tier.update({ where: { id: rw.tier.id }, data: { canAddFarmers: true } });
    const o = await officer([rw.district.id], { login: false });
    const d = await approvedDistributor(rw);
    const pending = await distributor(rw, { login: false });
    const l = await appLogin(mobile());
    const post = (extra: Record<string, unknown>) =>
      as(l.token).post('/farmer/register', registration(rw, { officerId: o.id, distributorId: d.id, ...extra }));
    const field = async (extra: Record<string, unknown>) => {
      const r = await post(extra);
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.message).toBe('Please correct the highlighted fields.');
      return r.body.error.details as { field: string; message: string }[];
    };
    expect(await field({ officerId: null })).toContainEqual({ field: 'body.officerId', message: 'Please select an Officer.' });
    expect(await field({ distributorId: pending.id })).toContainEqual({
      field: 'body.distributorId',
      message: 'This Distributor is not available for the selected Taluka.',
    });
    expect(await field({ dateOfBirth: day(-365 * 10) })).toContainEqual({
      field: 'body.dateOfBirth',
      message: 'You must be at least 18 years old.',
    });
    expect(await field({ dateOfBirth: day(2) })).toContainEqual({
      field: 'body.dateOfBirth',
      message: 'Date of birth cannot be in the future.',
    });
    expect((await field({ consentAccepted: false }))[0]!.field).toBe('body.consentAccepted');
    expect(await field({ farmLocation: { latitude: 51.5, longitude: -0.12 } })).toContainEqual({
      field: 'body.farmLocation.latitude',
      message: 'Please select the farm location on the map.',
    });
    expect(await field({ farmerName: 'Ra' })).toContainEqual({ field: 'body.farmerName', message: 'Name must be 3–60 characters.' });
    expect(await field({ farmerName: 'Ramesh 007' })).toContainEqual({ field: 'body.farmerName', message: 'Use letters and spaces only.' });
    expect(await field({ districtId: w.district.id })).toContainEqual({
      field: 'body.districtId',
      message: 'Choose a District in the selected State',
    });
    expect(await field({ otherVillageName: 'New Wadi' })).toContainEqual({
      field: 'body.otherVillageName',
      message: 'Choose a village or type its name, not both',
    });
    // Q26: the village is compulsory (from the list or typed).
    expect(await field({ villageId: null })).toContainEqual({ field: 'body.villageId', message: VILLAGE_REQUIRED });
    expect(await field({ villageId: undefined, otherVillageName: '  ' })).toContainEqual({
      field: 'body.villageId',
      message: VILLAGE_REQUIRED,
    });
    expect(await field({ villageId: null, otherVillageName: String(rw.village.name).toUpperCase() })).toContainEqual({
      field: 'body.otherVillageName',
      message: 'This village is in the list. Please select it.',
    });
    const badKey = await as(l.token).post('/farmer/register', {}).set('Idempotency-Key', 'x'.repeat(65));
    expect(badKey.status).toBe(422);
    expect(await prisma.farmerProfile.count({ where: { userId: l.userId } })).toBe(0);
  });

  it('registers the farmer (ASSIGNED), notifies the assignees and admins, attaches the photo; a second call returns it', async () => {
    const allScope = await createUser({ 'farmers:list': 'ALL', 'farmers:view': 'ALL' });
    const ownScope = await createUser({ 'farmers:list': 'OWN', 'farmers:view': 'OWN' });
    const rw = await fieldWorld();
    await prisma.tier.update({ where: { id: rw.tier.id }, data: { canAddFarmers: true } });
    const o = await officer([rw.district.id]);
    const d = await approvedDistributor(rw);
    const m = mobile();
    const l = await appLogin(m, 'device-reg', { language: 'hi' });
    const photo = await upload('FARMER_PHOTO', sessionOf(l));
    const r = await as(l.token)
      .post('/farmer/register', registration(rw, { officerId: o.id, distributorId: d.id, photoFileKey: photo }))
      .set('Idempotency-Key', randomUUID());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.message).toBe('Registration completed.');
    expect(r.body.data).toMatchObject({ assignmentStatus: 'ASSIGNED', nextScreen: 'DASHBOARD' });
    expect(r.body.data.farmerCode).toMatch(/^FRM-\d{6}$/);
    const f = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: r.body.data.farmerId } });
    expect(f).toMatchObject({
      userId: l.userId,
      mobile: m,
      // One rule with F2.2 (splitFarmerName): first word = first name, the rest = last name.
      firstName: 'Ramesh',
      lastName: 'Ganpat Patil',
      source: 'APP',
      status: 'ACTIVE',
      loginEnabled: true,
      officerId: o.id,
      distributorId: d.id,
      villageId: rw.village.id,
      whatsappConfirmed: true,
      language: 'hi',
      photoKey: photo,
      address: 'Near the temple',
      farmAddress: 'Gat No. 12',
      createdById: l.userId,
    });
    expect(f.consentAt).not.toBeNull();
    expect(Number(f.farmLatitude)).toBe(18.52043);
    expect(await prisma.farmerAssignment.count({ where: { farmerId: f.id, source: 'CREATE' } })).toBe(2);
    expect(await prisma.storedFile.findUniqueOrThrow({ where: { key: photo } })).toMatchObject({ refType: 'farmer', refId: f.id });
    expect((await notes(o.userId!, 'NEW_FARMER_OFFICER')).length).toBe(1);
    expect((await notes(d.userId!, 'NEW_FARMER_DISTRIBUTOR')).length).toBe(1);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: l.userId } })).toMatchObject({
      firstName: 'Ramesh',
      lastName: 'Ganpat Patil',
    });
    expect(await prisma.auditLog.count({ where: { action: 'FARMER_CREATED', entityId: f.id, actorId: l.userId } })).toBe(1);
    // Q112: Super Admins (and ALL-scope farmer list + view holders) hear about the self-registration; OWN holders do not.
    const sa = await superAdmin();
    const adminNote = (await notes(sa.user.id, 'NEW_FARMER_ADMIN')).find((n) => n.message.includes(f.code))!;
    expect(adminNote).toMatchObject({
      title: 'New farmer registered: Ramesh Ganpat Patil',
      message: `Ramesh Ganpat Patil (${f.code}, mobile ${m.slice(0, 2)}XXXXXX${m.slice(8)}) from ${rw.village.name}, ${rw.district.name} registered in the Farmer App.`,
      deepLink: { screen: 'FARMER', params: { farmerId: f.id } },
    });
    expect((await notes(allScope.user.id, 'NEW_FARMER_ADMIN')).some((n) => n.message.includes(f.code))).toBe(true);
    expect((await notes(ownScope.user.id, 'NEW_FARMER_ADMIN')).some((n) => n.message.includes(f.code))).toBe(false);

    expect((await as(l.token).get('/farmer/farms')).status).toBe(200);
    const again = await as(l.token).post('/farmer/register', registration(rw, { officerId: o.id, distributorId: d.id }));
    expect(again.status).toBe(201);
    expect(again.body.data.farmerId).toBe(f.id);
    expect((await notes(sa.user.id, 'NEW_FARMER_ADMIN')).filter((n) => n.message.includes(f.code))).toHaveLength(1);
    const next = await refresh(l.refreshToken);
    expect(next.body.data).toMatchObject({ nextScreen: 'DASHBOARD', user: { name: 'Ramesh Ganpat Patil', language: 'hi' } });
  });

  it('"Other" village: placeholder village + request; UNASSIGNED when the lists are empty', async () => {
    const ew = await fieldWorld();
    const l = await appLogin(mobile());
    const r = await as(l.token).post(
      '/farmer/register',
      registration(ew, { villageId: null, otherVillageName: 'Navi  Wadi', farmerName: 'Sakharam' }),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.assignmentStatus).toBe('UNASSIGNED');
    const f = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: r.body.data.farmerId }, include: { village: true } });
    expect(f.lastName).toBeNull();
    expect(f.village).toMatchObject({ name: OTHER_VILLAGE_PLACEHOLDER, parentId: ew.taluka.id, level: 'VILLAGE', isActive: false });
    expect(await prisma.otherVillageRequest.findFirstOrThrow({ where: { farmerId: f.id } })).toMatchObject({
      talukaId: ew.taluka.id,
      name: 'Navi Wadi',
      status: 'PENDING',
    });
    const sa = await superAdmin();
    expect((await notes(sa.user.id, 'NEW_FARMER_ADMIN')).find((n) => n.message.includes(f.code))!.message).toContain(
      `from Navi Wadi, ${ew.district.name}`,
    );
    // The placeholder is reused, and the pickers never show it.
    const l2 = await appLogin(mobile());
    const r2 = await as(l2.token).post('/farmer/register', registration(ew, { villageId: null, otherVillageName: 'Juni Wadi' }));
    expect(r2.status, JSON.stringify(r2.body)).toBe(201);
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: r2.body.data.farmerId } })).villageId).toBe(f.villageId);
    expect(await prisma.location.count({ where: { parentId: ew.taluka.id, name: OTHER_VILLAGE_PLACEHOLDER } })).toBe(1);
  });

  it('403 without an app login mobile or for a non-farmer; 409 when the number was taken meanwhile', async () => {
    const role = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
    const plain = await createUser(null, { roleIds: [role.id] });
    const r = await as(plain.token).post('/farmer/register', registration(w));
    expect(r.status).toBe(403);
    expect(r.body.error.message).toBe('Please log in again with your mobile number.');
    const admin = await createUser(null);
    expect((await as(admin.token).post('/farmer/register', registration(w))).status).toBe(403);

    const m = mobile();
    const l = await appLogin(m);
    await manualFarmer(w, m);
    const taken = await as(l.token).post('/farmer/register', registration(w));
    expect(taken.status).toBe(409);
    expect(taken.body.error.message).toBe('This number is already registered with another account.');
  });
});

/** A registered app farmer in `mw` (no officers or distributors there, so registration needs none). */
async function registeredFarmer(device = 'device-main') {
  const m = mobile();
  const l = await appLogin(m, device);
  const r = await as(l.token).post('/farmer/register', registration(mw, { farmerName: 'Gopal Shinde' }));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { ...l, mobile: m, farmerId: r.body.data.farmerId as string };
}

describe('F2.8 / F2.9 Change mobile', () => {
  it('Q82 / Q158: off by default: 403 MOBILE_CHANGE_ADMIN_ONLY; the Admin changes the number (PUT /farmers/:id)', async () => {
    const f = await registeredFarmer('device-off');
    const asked = mobile();
    const r = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile: asked });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: 'MOBILE_CHANGE_ADMIN_ONLY', message: MOBILE_CHANGE_ADMIN_ONLY });
    const v = await as(f.token).post('/farmer/profile/mobile/verify', {
      otpRequestId: randomUUID(),
      otp: '123456',
      isWhatsappNumber: false,
    });
    expect(v.status).toBe(403);
    expect(v.body.error.code).toBe('MOBILE_CHANGE_ADMIN_ONLY');
    expect(smsCount(asked)).toBe(0);
    expect(smsCount(f.mobile)).toBe(1);

    const newMobile = mobile();
    const put = await api()
      .put(`${P}/farmers/${f.farmerId}`)
      .set(bearer((await superAdmin()).token))
      .send({ mobile: newMobile });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.farmerId } })).mobile).toBe(newMobile);
    // The new number logs in to the same farmer; the old number (e.g. a recycled SIM) no longer opens the account.
    const viaNew = await appLogin(newMobile, 'device-new');
    expect(viaNew.userId).toBe(f.userId);
    expect(viaNew.data.nextScreen).toBe('DASHBOARD');
    const viaOld = await appLogin(f.mobile, 'device-old');
    expect(viaOld.userId).not.toBe(f.userId);
    expect(viaOld.data.nextScreen).toBe('REGISTRATION_FORM');
  });

  describe('with Setting farmer.selfMobileChange on', () => {
    beforeAll(() => setting('farmer.selfMobileChange', true));
    afterAll(() => setting('farmer.selfMobileChange', false));
    it('checks the new number, verifies the OTP and ends the other sessions', async () => {
      const f = await registeredFarmer('device-A');
      const b = await appLogin(f.mobile, 'device-B', { fcmToken: `fcm-${uid()}` });
      expect(b.userId).toBe(f.userId);
      await as(f.token).put('/common/device-token', { fcmToken: `fcm-${uid()}`, platform: 'android', deviceId: 'device-A' });

      const same = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile: f.mobile });
      expect(same.status).toBe(422);
      expect(same.body.error.details[0]).toEqual({ field: 'body.newMobile', message: 'This is your current mobile number.' });
      const other = await manualFarmer(w);
      const taken = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile: other.mobile });
      expect(taken.status).toBe(409);
      expect(taken.body.error.message).toBe('This number is already registered with another account.');

      const newMobile = mobile();
      const req = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile });
      expect(req.status, JSON.stringify(req.body)).toBe(200);
      expect(req.body.data).toMatchObject({ otpLength: 6, resendAfterSec: 30 });
      expect(lastSms(newMobile)!.purpose).toBe('MOBILE_CHANGE');
      const repeat = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile });
      expect(repeat.body.data.otpRequestId).toBe(req.body.data.otpRequestId);
      const id = req.body.data.otpRequestId as string;
      const otp = lastSms(newMobile)!.otp;

      // Another farmer cannot use this OTP request.
      const stranger = await registeredFarmer('device-S');
      const foreign = await as(stranger.token).post('/farmer/profile/mobile/verify', { otpRequestId: id, otp, isWhatsappNumber: false });
      expect(foreign.status).toBe(422);
      expect(foreign.body.error.message).toBe('OTP expired. Please resend.');

      const wrong = await as(f.token).post('/farmer/profile/mobile/verify', {
        otpRequestId: id,
        otp: wrongOf(otp),
        isWhatsappNumber: true,
      });
      expect(wrong.status).toBe(422);
      expect(wrong.body.error.details).toContainEqual({ field: 'attemptsLeft', message: '4' });
      const done = await as(f.token).post('/farmer/profile/mobile/verify', { otpRequestId: id, otp, isWhatsappNumber: true });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body.message).toBe('Mobile number updated.');
      expect(done.body.data).toEqual({ mobileMasked: `${newMobile.slice(0, 2)}XXXXXX${newMobile.slice(8)}`, isWhatsappNumber: true });

      expect(await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.farmerId } })).toMatchObject({
        mobile: newMobile,
        whatsappConfirmed: true,
      });
      expect((await prisma.appAccount.findUniqueOrThrow({ where: { app_userId: { app: 'FARMER', userId: f.userId } } })).mobile).toBe(
        newMobile,
      );
      expect((await as(f.token).get('/me')).status).toBe(200);
      const bMe = await as(b.token).get('/me');
      expect(bMe.status).toBe(401);
      expect(bMe.body.error.code).toBe('SESSION_REVOKED');
      const bRefresh = await refresh(b.refreshToken);
      expect(bRefresh.status).toBe(401);
      expect(bRefresh.body.error).toMatchObject({
        code: 'SESSION_REVOKED',
        message: 'Your mobile number was changed. Please log in again.',
      });
      expect(await prisma.deviceToken.count({ where: { userId: f.userId, deviceId: 'device-B' } })).toBe(0);
      expect(await prisma.deviceToken.count({ where: { userId: f.userId, deviceId: 'device-A' } })).toBe(1);
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'FARMER_UPDATED', entityId: f.farmerId } });
      expect(audit.oldValues).toMatchObject({ mobile: f.mobile });
      expect(audit.newValues).toMatchObject({ mobile: newMobile, whatsappConfirmed: true });

      const again = await appLogin(newMobile, 'device-C');
      expect(again.userId).toBe(f.userId);
      expect(again.data.nextScreen).toBe('DASHBOARD');
      const old = await appLogin(f.mobile, 'device-D');
      expect(old.userId).not.toBe(f.userId);
      expect(old.data.nextScreen).toBe('REGISTRATION_FORM');
    });

    it('a farmer who is also a Distributor (legacy link) cannot change the number in the app, nor log in again', async () => {
      const f = await registeredFarmer('device-dm');
      const d = await distributor(w, { login: false });
      const distRole = await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } });
      await prisma.userRole.create({ data: { userId: f.userId, roleId: distRole.id } });
      await prisma.distributorProfile.update({ where: { id: d.id }, data: { userId: f.userId } });
      const r = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile: mobile() });
      expect(r.status).toBe(409);
      expect(r.body.error.message).toBe('Your number is also used for your Distributor account. Please contact SCT Admin to change it.');
      await ageOtps(f.mobile);
      const login = await requestOtp(f.mobile);
      expect(login.status).toBe(409);
      expect(login.body.error.code).toBe('MOBILE_IN_USE');
    });

    it('MOBILE_IN_USE: a new number owned by a user with another role, or a farmer user given another role before F2.9', async () => {
      const f = await registeredFarmer('device-mc');
      const viewer = await prisma.role.findUniqueOrThrow({ where: { code: 'VIEWER' } });
      // A farmer-app login left on a number by a user who also holds an admin role (no farmer profile).
      const staff = await createUser(null, { roleIds: [viewer.id] });
      const theirs = mobile();
      await prisma.appAccount.create({ data: { app: 'FARMER', mobile: theirs, userId: staff.user.id } });
      const taken = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile: theirs });
      expect(taken.status).toBe(409);
      expect(taken.body.error).toMatchObject({ code: 'MOBILE_IN_USE', message: MOBILE_IN_USE });
      // A Distributor's number (another user): the doc's 409 CONFLICT text.
      const d = await distributor(w);
      const dm = (await prisma.distributorProfile.findUniqueOrThrow({ where: { id: d.id } })).mobile;
      const dist = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile: dm });
      expect(dist.status).toBe(409);
      expect(dist.body.error).toMatchObject({ code: 'CONFLICT', message: 'This number is already registered with another account.' });

      // OTP sent while FARMER-only; an admin role added before F2.9 → refused, the number stays.
      const newMobile = mobile();
      const req = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile });
      expect(req.status, JSON.stringify(req.body)).toBe(200);
      await prisma.userRole.create({ data: { userId: f.userId, roleId: viewer.id } });
      try {
        const v = await as(f.token).post('/farmer/profile/mobile/verify', {
          otpRequestId: req.body.data.otpRequestId,
          otp: lastSms(newMobile)!.otp,
          isWhatsappNumber: false,
        });
        expect(v.status).toBe(409);
        expect(v.body.error).toMatchObject({ code: 'MOBILE_IN_USE', message: MOBILE_IN_USE });
        expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.farmerId } })).mobile).toBe(f.mobile);
        const again = await as(f.token).post('/farmer/profile/mobile/request-otp', { newMobile: mobile() });
        expect(again.status).toBe(409);
        expect(again.body.error.code).toBe('MOBILE_IN_USE');
      } finally {
        await prisma.userRole.delete({ where: { userId_roleId: { userId: f.userId, roleId: viewer.id } } });
      }
    });
  });
});

describe('F2.19 / F2.20 Delete account', () => {
  it('is off by default; with it on, the OTP flow deletes the profile and ends the farmer sessions', async () => {
    const d = await approvedDistributor(w);
    const f = await registeredFarmer('device-del');
    await prisma.farmerProfile.update({ where: { id: f.farmerId }, data: { distributorId: d.id } });
    await as(f.token).put('/common/device-token', { fcmToken: `fcm-${uid()}`, platform: 'android', deviceId: 'device-del' });
    const off = await as(f.token).post('/farmer/account/delete/request-otp');
    expect(off.status).toBe(403);
    expect(off.body.error.message).toBe('Account deletion is not available. Please contact SCT support.');
    expect((await as(f.token).delete('/farmer/account', { otpRequestId: randomUUID(), otp: '123456' })).status).toBe(403);

    await setting('farmer.accountDeletionEnabled', true);
    try {
      const visit = await prisma.farmVisitRequest.create({
        data: { farmerId: f.farmerId, distributorId: d.id, visitDate: new Date(`${day(3)}T00:00:00Z`) },
      });
      const req = await as(f.token).post('/farmer/account/delete/request-otp');
      expect(req.status, JSON.stringify(req.body)).toBe(200);
      expect(lastSms(f.mobile)!.purpose).toBe('ACCOUNT_DELETE');
      const id = req.body.data.otpRequestId as string;
      const otp = lastSms(f.mobile)!.otp;
      const wrong = await as(f.token).delete('/farmer/account', { otpRequestId: id, otp: wrongOf(otp) });
      expect(wrong.status).toBe(422);
      const r = await as(f.token).delete('/farmer/account', { otpRequestId: id, otp, reason: 'Not farming any more' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.message).toBe('Your account deletion request has been submitted.');
      expect(r.body.data).toEqual({ status: 'SUBMITTED' });

      const profile = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.farmerId } });
      expect(profile.deletedAt).not.toBeNull();
      expect(profile.loginEnabled).toBe(false);
      expect(await prisma.farmVisitRequest.findUniqueOrThrow({ where: { id: visit.id } })).toMatchObject({
        status: 'CANCELLED',
        cancelSource: 'FARMER',
        cancelReason: 'Farmer deleted the account',
      });
      expect(await prisma.accountDeletion.findFirstOrThrow({ where: { farmerId: f.farmerId } })).toMatchObject({
        status: 'SUBMITTED',
        reason: 'Not farming any more',
      });
      expect(await prisma.appAccount.count({ where: { userId: f.userId } })).toBe(0);
      expect(await prisma.deviceToken.count({ where: { userId: f.userId } })).toBe(0);
      expect((await as(f.token).get('/me')).status).toBe(401);
      const rf = await refresh(f.refreshToken);
      expect(rf.body.error).toMatchObject({ code: 'SESSION_REVOKED', message: 'Your account has been deleted.' });
      expect(await prisma.auditLog.count({ where: { action: 'FARMER_DELETED', entityId: f.farmerId } })).toBe(1);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: f.userId } })).isActive).toBe(true);

      const back = await appLogin(f.mobile, 'device-del');
      expect(back.data.nextScreen).toBe('REGISTRATION_FORM');
      expect(back.userId).not.toBe(f.userId);

      // Restored by an admin before the job: CANCELLED; otherwise anonymised.
      const restored = await registeredFarmer('device-res');
      const rq = await as(restored.token).post('/farmer/account/delete/request-otp');
      expect(
        (
          await as(restored.token).delete('/farmer/account', {
            otpRequestId: rq.body.data.otpRequestId,
            otp: lastSms(restored.mobile)!.otp,
          })
        ).status,
      ).toBe(200);
      await prisma.farmerProfile.update({ where: { id: restored.farmerId }, data: { deletedAt: null } });

      await setting('farmer.deletionGraceDays', 0);
      const result = await anonymiseDeletedFarmers(new Date());
      expect(result.anonymised).toBeGreaterThanOrEqual(1);
      expect(result.cancelled).toBeGreaterThanOrEqual(1);
      expect(await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.farmerId } })).toMatchObject({
        firstName: 'Deleted farmer',
        lastName: null,
        mobile: '0000000000',
        dateOfBirth: null,
        farmLatitude: null,
        whatsappConfirmed: null,
      });
      expect((await prisma.accountDeletion.findFirstOrThrow({ where: { farmerId: f.farmerId } })).status).toBe('ANONYMISED');
      expect((await prisma.accountDeletion.findFirstOrThrow({ where: { farmerId: restored.farmerId } })).status).toBe('CANCELLED');
    } finally {
      await setting('farmer.accountDeletionEnabled', false);
      await setting('farmer.deletionGraceDays', 30);
    }
  });
});

describe('Auth on the bearer routes', () => {
  it('anonymous calls get 401', async () => {
    for (const [method, path] of [
      ['put', '/common/device-token'],
      ['get', '/farmer/registration/officers'],
      ['get', '/farmer/registration/distributors'],
      ['post', '/farmer/register'],
      ['post', '/farmer/profile/mobile/request-otp'],
      ['post', '/farmer/profile/mobile/verify'],
      ['post', '/farmer/account/delete/request-otp'],
      ['delete', '/farmer/account'],
    ] as const)
      expect((await api()[method](`${P}${path}`)).status, path).toBe(401);
  });
});
