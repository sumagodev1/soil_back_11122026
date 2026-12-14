import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, uid } from '../helpers/api';
import { call, mobile, ok } from '../helpers/meetings';
import { distributor, fieldWorld as baseFieldWorld, type FieldWorld } from '../helpers/tasks';
import { setOtpSender, type OtpMessage } from '../../src/modules/app-auth/app-auth.sms';
import { MOBILE_IN_USE } from '../../src/modules/app-auth/app-auth.accounts';
import { DIST_INACTIVE, DIST_LOGIN_DISABLED, DIST_NOT_REGISTERED } from '../../src/modules/app-auth/app-auth.distributor';
import { NO_AREAS } from '../../src/modules/distributor-app/distributor-app.account.routes';
import { getSetting } from '../../src/modules/settings/settings.service';

/**
 * Distributor App API group "auth": OTP login A1–A4 with X-App-Type: distributor (account checks, user linking,
 * MOBILE_IN_USE, profile gate in A3 / A4), D1.8 language and D1.9 territory. OTPs are captured with setOtpSender.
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
const H = (device = 'dist-device-1') => ({
  'X-App-Type': 'distributor',
  'X-Device-Id': device,
  'X-Platform': 'android',
  'X-App-Version': '1.0.0',
});
const ageOtps = (m: string, seconds = 31 * 60) =>
  prisma.$executeRaw`UPDATE sct_otp_requests SET created_at = created_at - make_interval(secs => ${seconds}::int) WHERE mobile = ${m}`;
const requestOtp = (m: string, headers: Record<string, string> = H()) =>
  api().post(`${P}/auth/otp/request`).set(headers).send({ mobile: m });
const verify = (body: Record<string, unknown>, headers: Record<string, string> = H()) =>
  api().post(`${P}/auth/otp/verify`).set(headers).send(body);
const refresh = (refreshToken: string) => api().post(`${P}/auth/token/refresh`).send({ refreshToken });

interface AppLogin {
  token: string;
  refreshToken: string;
  userId: string;
  data: Record<string, unknown> & { nextScreen: string; profileStatus: string | null; user: { id: string; name: string | null } };
}
async function appLogin(m: string, extra: Record<string, unknown> = {}, device = 'dist-device-1'): Promise<AppLogin> {
  await ageOtps(m);
  const r = await requestOtp(m, H(device));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const v = await verify({ otpRequestId: r.body.data.otpRequestId, mobile: m, otp: lastSms(m)!.otp, ...extra }, H(device));
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  return { token: v.body.data.accessToken, refreshToken: v.body.data.refreshToken, userId: v.body.data.user.id, data: v.body.data };
}

/** The support phone the account-check errors carry (C1 supportPhone), or null when not configured. */
async function supportDetails() {
  const phone = (await getSetting<string>('company.supportPhone'))?.trim() || (await getSetting<string>('support.helplineNumber'))?.trim();
  return phone ? [{ field: 'supportPhone', message: phone }] : undefined;
}

/** A distributor created by SCT with no linked user (the app login links / creates one). */
async function unlinked(w: FieldWorld, opts: { mobile?: string; areaIds?: string[] } = {}) {
  const m = opts.mobile ?? mobile();
  const d = await ok('/distributors', {
    businessName: `Agro ${uid()}`,
    ownerName: 'Suresh Jadhav',
    mobile: m,
    tierId: w.tier.id,
    areaIds: opts.areaIds ?? [w.district.id],
  });
  await prisma.distributorProfile.update({ where: { id: d.id }, data: { accountStatus: 'ACTIVE' } });
  return { id: d.id, mobile: m };
}
const mobileOf = async (id: string) => (await prisma.distributorProfile.findUniqueOrThrow({ where: { id } })).mobile;
const setProfile = (id: string, data: Record<string, unknown>) => prisma.distributorProfile.update({ where: { id }, data });

let w: FieldWorld;
beforeAll(async () => {
  w = await fieldWorld();
});

describe('A1 Request OTP (distributor)', () => {
  it('unknown mobile → 403 ACCOUNT_NOT_REGISTERED, no OTP sent', async () => {
    const m = mobile();
    const r = await requestOtp(m);
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: 'ACCOUNT_NOT_REGISTERED', message: DIST_NOT_REGISTERED });
    expect(r.body.error.details).toEqual(await supportDetails());
    expect(smsCount(m)).toBe(0);
  });

  it('pending activation / suspended / deactivated → ACCOUNT_INACTIVE; login off → LOGIN_DISABLED; deleted → not registered', async () => {
    const d = await unlinked(w);
    for (const accountStatus of ['PENDING_ACTIVATION', 'SUSPENDED', 'DEACTIVATED'] as const) {
      await setProfile(d.id, { accountStatus });
      const r = await requestOtp(d.mobile);
      expect(r.status, accountStatus).toBe(403);
      expect(r.body.error).toMatchObject({ code: 'ACCOUNT_INACTIVE', message: DIST_INACTIVE });
    }
    await setProfile(d.id, { accountStatus: 'ACTIVE', loginEnabled: false });
    const off = await requestOtp(d.mobile);
    expect(off.status).toBe(403);
    expect(off.body.error).toMatchObject({ code: 'LOGIN_DISABLED', message: DIST_LOGIN_DISABLED });
    expect(off.body.error.details).toEqual(await supportDetails());
    await setProfile(d.id, { loginEnabled: true, deletedAt: new Date() });
    expect((await requestOtp(d.mobile)).body.error.code).toBe('ACCOUNT_NOT_REGISTERED');
    expect(smsCount(d.mobile)).toBe(0);
  });

  it("an inactive linked user → ACCOUNT_INACTIVE; a farmer's number is not a distributor login", async () => {
    const d = await distributor(w);
    await prisma.user.update({ where: { id: d.userId! }, data: { isActive: false } });
    const r = await requestOtp(await mobileOf(d.id));
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('ACCOUNT_INACTIVE');
    const f = await ok('/farmers', { firstName: 'Sita', lastName: `M${uid()}`, mobile: mobile(), villageId: w.village.id });
    expect((await requestOtp(f.mobile as string)).body.error.code).toBe('ACCOUNT_NOT_REGISTERED');
  });
});

describe('A3 Verify OTP (distributor)', () => {
  it('first login links a new DISTRIBUTOR user; profile gate NOT_STARTED → BUSINESS_PROFILE_FORM', async () => {
    const d = await unlinked(w);
    const l = await appLogin(d.mobile, { language: 'mr' });
    expect(l.data).toMatchObject({
      user: { appType: 'distributor', name: 'Suresh Jadhav', language: 'mr' },
      nextScreen: 'BUSINESS_PROFILE_FORM',
      profileStatus: 'NOT_STARTED',
      rejectionRemarks: null,
      tokenType: 'Bearer',
    });
    const p = await prisma.distributorProfile.findUniqueOrThrow({ where: { id: d.id } });
    expect(p.userId).toBe(l.userId);
    const roles = await prisma.userRole.findMany({ where: { userId: l.userId }, include: { role: true } });
    expect(roles.map((r) => r.role.code)).toEqual(['DISTRIBUTOR']);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: l.userId } });
    expect(user.username).toMatch(/^d_[0-9a-f]{20}$/);
    expect(user.firstName).toBe('Suresh Jadhav');
    expect(await prisma.appAccount.findUnique({ where: { app_mobile: { app: 'DISTRIBUTOR', mobile: d.mobile } } })).toMatchObject({
      userId: l.userId,
      language: 'mr',
    });
    expect(await prisma.auditLog.count({ where: { action: 'DISTRIBUTOR_USER_LINKED', entityId: d.id, actorId: l.userId } })).toBe(1);
    expect(await prisma.appSession.findUnique({ where: { familyId: (await sessionId(l.token))! } })).toMatchObject({
      app: 'DISTRIBUTOR',
      deviceId: 'dist-device-1',
    });

    // Profile APIs work before approval; business APIs answer 403 PROFILE_NOT_APPROVED.
    expect((await api().get(`${P}/distributor/profile`).set(bearer(l.token))).status).toBe(200);
    const gated = await api().get(`${P}/distributor/territory`).set(bearer(l.token));
    expect(gated.status).toBe(403);
    expect(gated.body.error).toMatchObject({ code: 'PROFILE_NOT_APPROVED' });
    expect(gated.body.error.details).toEqual([{ field: 'profileStatus', message: 'NOT_STARTED' }]);

    // A second login reuses the same user (no duplicate user, no second link audit).
    const again = await appLogin(d.mobile, {}, 'dist-device-2');
    expect(again.userId).toBe(l.userId);
    expect(again.data.user).toMatchObject({ language: 'mr' });
    expect(await prisma.auditLog.count({ where: { action: 'DISTRIBUTOR_USER_LINKED', entityId: d.id } })).toBe(1);
  });

  it('a profile already linked by SCT keeps its user; an unlinked profile reuses its app-account user', async () => {
    const d = await distributor(w);
    const l = await appLogin(await mobileOf(d.id));
    expect(l.userId).toBe(d.userId);
    expect(await prisma.auditLog.count({ where: { action: 'DISTRIBUTOR_USER_LINKED', entityId: d.id, actorId: d.userId } })).toBe(0);

    const u = await unlinked(w);
    const first = await appLogin(u.mobile);
    await setProfile(u.id, { userId: null }); // SCT unlinked the user
    const second = await appLogin(u.mobile);
    expect(second.userId).toBe(first.userId);
    expect((await prisma.distributorProfile.findUniqueOrThrow({ where: { id: u.id } })).userId).toBe(first.userId);
  });

  it('MOBILE_IN_USE: an unlinked distributor whose number is a farmer linked to a FARMER user; nothing is changed', async () => {
    const m = mobile();
    const f = await ok('/farmers', { firstName: 'Sita', lastName: `M${uid()}`, mobile: m, villageId: w.village.id });
    const farmerRole = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
    const fu = await createUser(null, { roleIds: [farmerRole.id] });
    const fuId = (await prisma.user.findFirstOrThrow({ where: { email: fu.user.email } })).id;
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { userId: fuId } });
    const d = await unlinked(w, { mobile: m });
    const r = await requestOtp(m);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'MOBILE_IN_USE', message: MOBILE_IN_USE });
    expect(smsCount(m)).toBe(0);
    expect((await prisma.distributorProfile.findUniqueOrThrow({ where: { id: d.id } })).userId).toBeNull();
    const roles = await prisma.userRole.findMany({ where: { userId: fuId }, include: { role: true } });
    expect(roles.map((x) => x.role.code)).toEqual(['FARMER']);
  });

  it('account changed between A1 and A3 → 403 at verify, no session', async () => {
    const d = await unlinked(w);
    const r = await requestOtp(d.mobile);
    expect(r.status).toBe(200);
    await setProfile(d.id, { accountStatus: 'SUSPENDED' });
    const v = await verify({ otpRequestId: r.body.data.otpRequestId, mobile: d.mobile, otp: lastSms(d.mobile)!.otp });
    expect(v.status).toBe(403);
    expect(v.body.error.code).toBe('ACCOUNT_INACTIVE');
    expect((await prisma.distributorProfile.findUniqueOrThrow({ where: { id: d.id } })).userId).toBeNull();
  });

  it('a distributor OTP is not a farmer OTP (scope per app)', async () => {
    const d = await unlinked(w);
    const r = await requestOtp(d.mobile);
    const v = await verify(
      { otpRequestId: r.body.data.otpRequestId, mobile: d.mobile, otp: lastSms(d.mobile)!.otp },
      { ...H(), 'X-App-Type': 'farmer' },
    );
    expect(v.status).toBe(422);
    expect(v.body.error.message).toBe('OTP expired. Please resend.');
  });
});

/** The session (refresh family) id of an access token. */
async function sessionId(token: string) {
  return (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sid?: string }).sid ?? null;
}

describe('A4 Refresh (distributor): profile gate routing and revocation', () => {
  it('nextScreen / profileStatus follow the Profile Verification Status; tokens rotate', async () => {
    const d = await unlinked(w);
    const l = await appLogin(d.mobile);
    let rt = l.refreshToken;
    const step = async (data: Record<string, unknown>, nextScreen: string, profileStatus: string, remarks: string | null = null) => {
      await setProfile(d.id, data);
      const r = await refresh(rt);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.data).toMatchObject({ nextScreen, profileStatus, rejectionRemarks: remarks, user: { id: l.userId } });
      expect(r.body.data.refreshToken).not.toBe(rt);
      rt = r.body.data.refreshToken;
    };
    await step({ verificationStatus: 'DRAFT' }, 'BUSINESS_PROFILE_FORM', 'DRAFT');
    await step({ verificationStatus: 'PENDING_VERIFICATION' }, 'PROFILE_UNDER_VERIFICATION', 'PENDING_VERIFICATION');
    await step(
      { verificationStatus: 'REJECTED', verificationRemarks: 'License copy is unreadable' },
      'PROFILE_REJECTED',
      'REJECTED',
      'License copy is unreadable',
    );
    await step({ verificationStatus: 'APPROVED' }, 'DASHBOARD', 'APPROVED');
    // The used refresh token no longer works.
    expect((await refresh(l.refreshToken)).status).toBe(401);
  });

  it('suspended → 401 SESSION_REVOKED (distributor text) and A1 refuses; login off → 401 SESSION_REVOKED', async () => {
    const d = await unlinked(w);
    const l = await appLogin(d.mobile);
    await setProfile(d.id, { accountStatus: 'SUSPENDED' });
    const r = await refresh(l.refreshToken);
    expect(r.status).toBe(401);
    expect(r.body.error).toMatchObject({ code: 'SESSION_REVOKED', message: DIST_INACTIVE });
    // The ended session stays ended with the same text.
    expect((await refresh(l.refreshToken)).body.error).toMatchObject({ code: 'SESSION_REVOKED', message: DIST_INACTIVE });
    expect((await requestOtp(d.mobile)).body.error.code).toBe('ACCOUNT_INACTIVE');

    const d2 = await unlinked(w);
    const l2 = await appLogin(d2.mobile);
    await setProfile(d2.id, { loginEnabled: false });
    const off = await refresh(l2.refreshToken);
    expect(off.status).toBe(401);
    expect(off.body.error.code).toBe('SESSION_REVOKED');
    expect((await requestOtp(d2.mobile)).body.error.code).toBe('LOGIN_DISABLED');
  });

  it('SCT suspends / turns login off through the Admin API → the session ends (401 SESSION_REVOKED)', async () => {
    const d = await unlinked(w);
    const l = await appLogin(d.mobile);
    const res = await call('patch', `/distributors/${d.id}/account-status`, { status: 'SUSPENDED', reason: 'Test suspend' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await refresh(l.refreshToken)).body.error.code).toBe('SESSION_REVOKED');

    const d2 = await unlinked(w);
    const l2 = await appLogin(d2.mobile);
    expect((await call('patch', `/distributors/${d2.id}/login-permission`, { loginEnabled: false })).status).toBe(200);
    expect((await refresh(l2.refreshToken)).body.error.code).toBe('SESSION_REVOKED');
  });
});

describe('D1.8 Update language', () => {
  it('saves mr / hi / en before approval (A4 returns it); rejects unknown codes', async () => {
    const d = await unlinked(w);
    const l = await appLogin(d.mobile, { language: 'en' });
    const bad = await api().put(`${P}/distributor/profile/language`).set(bearer(l.token)).send({ language: 'fr' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0]).toMatchObject({ field: 'body.language', message: 'Choose Marathi, Hindi or English.' });
    const r = await api().put(`${P}/distributor/profile/language`).set(bearer(l.token)).send({ language: 'hi' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ success: true, data: { language: 'hi' } });
    expect((await prisma.appAccount.findUniqueOrThrow({ where: { app_userId: { app: 'DISTRIBUTOR', userId: l.userId } } })).language).toBe(
      'hi',
    );
    const after = await refresh(l.refreshToken);
    expect(after.body.data.user.language).toBe('hi');
    const audits = await prisma.auditLog.count({ where: { entityId: d.id, action: 'DISTRIBUTOR_PROFILE_UPDATED' } });
    expect((await api().put(`${P}/distributor/profile/language`).set(bearer(l.token)).send({ language: 'hi' })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { entityId: d.id, action: 'DISTRIBUTOR_PROFILE_UPDATED' } })).toBe(audits);
  });

  it('a distributor linked by SCT without an OTP login gets its app account created', async () => {
    const d = await distributor(w);
    const r = await api().put(`${P}/distributor/profile/language`).set(bearer(d.session!.token)).send({ language: 'mr' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await prisma.appAccount.findUnique({ where: { app_userId: { app: 'DISTRIBUTOR', userId: d.userId! } } })).toMatchObject({
      mobile: await mobileOf(d.id),
      language: 'mr',
    });
  });

  it('not a distributor → 403', async () => {
    const admin = await createUser(null);
    const r = await api().put(`${P}/distributor/profile/language`).set(bearer(admin.token)).send({ language: 'mr' });
    expect(r.status).toBe(403);
  });
});

describe('D1.9 Territory', () => {
  it("lists only the caller's own areas with their parents; empty → message", async () => {
    const d = await distributor(w, { areaIds: [w.district.id] });
    const other = await distributor(w, { areaIds: [w.district2.id] });
    await setProfile(d.id, { verificationStatus: 'APPROVED' });
    await setProfile(other.id, { verificationStatus: 'APPROVED' });
    const r = await api().get(`${P}/distributor/territory`).set(bearer(d.session!.token));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.areaLevel).toBe('DISTRICT');
    expect(r.body.data.areas).toEqual([
      {
        areaId: w.district.id,
        name: w.district.name,
        level: 'DISTRICT',
        state: w.state.name,
        division: null,
        district: w.district.name,
        block: null,
        assignedFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        boundaryAvailable: false,
      },
    ]);
    expect(r.body.message).toBeUndefined();

    await prisma.distributorArea.deleteMany({ where: { distributorId: d.id } });
    const empty = await api().get(`${P}/distributor/territory`).set(bearer(d.session!.token));
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ message: NO_AREAS, data: { areaLevel: 'DISTRICT', areas: [] } });
    // The other distributor still sees its own area only.
    const o = await api().get(`${P}/distributor/territory`).set(bearer(other.session!.token));
    expect(o.body.data.areas.map((a: { areaId: string }) => a.areaId)).toEqual([w.district2.id]);
  });

  it('pending verification / rejected → 403 PROFILE_NOT_APPROVED with the status', async () => {
    const d = await distributor(w);
    for (const verificationStatus of ['PENDING_VERIFICATION', 'REJECTED'] as const) {
      await setProfile(d.id, { verificationStatus });
      const r = await api().get(`${P}/distributor/territory`).set(bearer(d.session!.token));
      expect(r.status).toBe(403);
      expect(r.body.error.details).toEqual([{ field: 'profileStatus', message: verificationStatus }]);
    }
  });
});
