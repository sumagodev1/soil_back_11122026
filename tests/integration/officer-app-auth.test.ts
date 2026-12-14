import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, uid } from '../helpers/api';
import { call, mobile, ok, setting } from '../helpers/meetings';
import { distributor, fieldWorld as baseFieldWorld, officer, type FieldWorld, type TestOfficer } from '../helpers/tasks';
import { setOtpSender, type OtpMessage } from '../../src/modules/app-auth/app-auth.sms';
import { MOBILE_IN_USE } from '../../src/modules/app-auth/app-auth.accounts';
import { OFFICER_INACTIVE, OFFICER_LOGIN_DISABLED, OFFICER_NOT_REGISTERED } from '../../src/modules/app-auth/app-auth.officer';
import { addDays, istStart } from '../../src/modules/field-work/field.shared';
import { todayIst } from '../../src/modules/profiles/profiles.shared';
import { getSetting } from '../../src/modules/settings/settings.service';

/**
 * Officer App API group "auth": OTP login A1–A4 with X-App-Type: officer (account checks, user linking, MOBILE_IN_USE,
 * revocation), O1.1 profile, O1.2 language and O1.3 dashboard (own data only). OTPs are captured with setOtpSender.
 */
const sms: OtpMessage[] = [];
beforeAll(() => setOtpSender({ send: async (m) => void sms.push(m) }));
afterAll(() => setOtpSender(null));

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
const H = (device = 'off-device-1') => ({
  'X-App-Type': 'officer',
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
async function appLogin(m: string, extra: Record<string, unknown> = {}, device = 'off-device-1'): Promise<AppLogin> {
  await ageOtps(m);
  const r = await requestOtp(m, H(device));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const v = await verify({ otpRequestId: r.body.data.otpRequestId, mobile: m, otp: lastSms(m)!.otp, ...extra }, H(device));
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  return { token: v.body.data.accessToken, refreshToken: v.body.data.refreshToken, userId: v.body.data.user.id, data: v.body.data };
}

async function supportDetails() {
  const phone = (await getSetting<string>('company.supportPhone'))?.trim() || (await getSetting<string>('support.helplineNumber'))?.trim();
  return phone ? [{ field: 'supportPhone', message: phone }] : undefined;
}

const mobileOf = async (id: string) => (await prisma.officerProfile.findUniqueOrThrow({ where: { id } })).mobile;
const setProfile = (id: string, data: Record<string, unknown>) => prisma.officerProfile.update({ where: { id }, data });
const rolesOf = async (userId: string) =>
  (await prisma.userRole.findMany({ where: { userId }, include: { role: true } })).map((r) => r.role.code).sort();
const get = (path: string, token: string) => api().get(`${P}${path}`).set(bearer(token));

let w: FieldWorld;
beforeAll(async () => {
  w = await fieldWorld();
});

describe('A1 Request OTP (officer)', () => {
  it('unknown mobile → 403 ACCOUNT_NOT_REGISTERED (officer text), no OTP sent', async () => {
    const m = mobile();
    const r = await requestOtp(m);
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: 'ACCOUNT_NOT_REGISTERED', message: OFFICER_NOT_REGISTERED });
    expect(r.body.error.details).toEqual(await supportDetails());
    expect(smsCount(m)).toBe(0);
  });

  it('suspended / deactivated → ACCOUNT_INACTIVE; login off → LOGIN_DISABLED; deleted → not registered', async () => {
    const o = await officer([w.district.id], { login: false });
    const m = await mobileOf(o.id);
    for (const status of ['SUSPENDED', 'DEACTIVATED'] as const) {
      await setProfile(o.id, { status });
      const r = await requestOtp(m);
      expect(r.status, status).toBe(403);
      expect(r.body.error).toMatchObject({ code: 'ACCOUNT_INACTIVE', message: OFFICER_INACTIVE });
      expect(r.body.error.details).toEqual(await supportDetails());
    }
    await setProfile(o.id, { status: 'ACTIVE', loginEnabled: false });
    const off = await requestOtp(m);
    expect(off.status).toBe(403);
    expect(off.body.error).toMatchObject({ code: 'LOGIN_DISABLED', message: OFFICER_LOGIN_DISABLED });
    expect(off.body.error.details).toEqual(await supportDetails());
    await setProfile(o.id, { loginEnabled: true, deletedAt: new Date() });
    expect((await requestOtp(m)).body.error.code).toBe('ACCOUNT_NOT_REGISTERED');
    expect(smsCount(m)).toBe(0);
  });

  it("an inactive linked user → ACCOUNT_INACTIVE; a farmer's / distributor's number is not an officer login", async () => {
    const o = await officer([w.district.id]);
    await prisma.user.update({ where: { id: o.userId! }, data: { isActive: false } });
    const r = await requestOtp(await mobileOf(o.id));
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('ACCOUNT_INACTIVE');
    const f = await ok('/farmers', { firstName: 'Sita', lastName: `M${uid()}`, mobile: mobile(), villageId: w.village.id });
    expect((await requestOtp(f.mobile as string)).body.error.code).toBe('ACCOUNT_NOT_REGISTERED');
    const d = await distributor(w, { login: false });
    const dm = (await prisma.distributorProfile.findUniqueOrThrow({ where: { id: d.id } })).mobile;
    expect((await requestOtp(dm)).body.error.code).toBe('ACCOUNT_NOT_REGISTERED');
  });

  it('the officer app sends an OTP to an ACTIVE officer with login on', async () => {
    const o = await officer([w.district.id], { login: false });
    const m = await mobileOf(o.id);
    const r = await requestOtp(m);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ otpRequestId: expect.any(String), expiresInSec: expect.any(Number) });
    expect(smsCount(m)).toBe(1);
  });
});

describe('A3 Verify OTP (officer)', () => {
  it('first login links a new OFFICER user; nextScreen DASHBOARD; a second login reuses it', async () => {
    const o = await officer([w.district.id], { login: false, name: 'Anil' });
    const m = await mobileOf(o.id);
    const l = await appLogin(m, { language: 'mr' });
    expect(l.data).toMatchObject({
      user: { appType: 'officer', name: o.name, language: 'mr' },
      nextScreen: 'DASHBOARD',
      profileStatus: null,
      rejectionRemarks: null,
      tokenType: 'Bearer',
    });
    expect((await prisma.officerProfile.findUniqueOrThrow({ where: { id: o.id } })).userId).toBe(l.userId);
    expect(await rolesOf(l.userId)).toEqual(['OFFICER']);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: l.userId } });
    expect(user.username).toMatch(/^o_[0-9a-f]{20}$/);
    expect(user.firstName).toBe('Anil');
    expect(await prisma.appAccount.findUnique({ where: { app_mobile: { app: 'OFFICER', mobile: m } } })).toMatchObject({
      userId: l.userId,
      language: 'mr',
    });
    expect(await prisma.auditLog.count({ where: { action: 'OFFICER_USER_LINKED', entityId: o.id, actorId: l.userId } })).toBe(1);
    expect(await prisma.appSession.findUnique({ where: { familyId: sessionId(l.token)! } })).toMatchObject({
      app: 'OFFICER',
      deviceId: 'off-device-1',
    });
    // The /officer APIs work with the app session.
    expect((await get('/officer/profile', l.token)).status).toBe(200);

    const again = await appLogin(m, {}, 'off-device-2');
    expect(again.userId).toBe(l.userId);
    expect(again.data.user).toMatchObject({ language: 'mr' });
    expect(await prisma.auditLog.count({ where: { action: 'OFFICER_USER_LINKED', entityId: o.id } })).toBe(1);
  });

  it('an officer linked by SCT keeps its own user (even with another role); an unlinked profile reuses its app-account user', async () => {
    const o = await officer([w.district.id]);
    const farmerRole = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
    await prisma.userRole.create({ data: { userId: o.userId!, roleId: farmerRole.id } });
    const l = await appLogin(await mobileOf(o.id));
    expect(l.userId).toBe(o.userId);
    expect(await rolesOf(o.userId!)).toEqual(['FARMER', 'OFFICER']);
    expect(await prisma.auditLog.count({ where: { action: 'OFFICER_USER_LINKED', entityId: o.id, actorId: o.userId! } })).toBe(0);

    const u = await officer([w.district.id], { login: false });
    const um = await mobileOf(u.id);
    const first = await appLogin(um);
    await setProfile(u.id, { userId: null }); // SCT unlinked the user
    const second = await appLogin(um);
    expect(second.userId).toBe(first.userId);
    expect((await prisma.officerProfile.findUniqueOrThrow({ where: { id: u.id } })).userId).toBe(first.userId);
  });

  it('MOBILE_IN_USE: the app-account user of an unlinked officer holds another role; nothing changes', async () => {
    const o = await officer([w.district.id], { login: false });
    const m = await mobileOf(o.id);
    const first = await appLogin(m);
    await setProfile(o.id, { userId: null });
    const farmerRole = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
    await prisma.userRole.create({ data: { userId: first.userId, roleId: farmerRole.id } });
    await ageOtps(m);
    const before = smsCount(m);
    const r = await requestOtp(m);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'MOBILE_IN_USE', message: MOBILE_IN_USE });
    expect(smsCount(m)).toBe(before);
    expect((await prisma.officerProfile.findUniqueOrThrow({ where: { id: o.id } })).userId).toBeNull();
  });

  it('account changed between A1 and A3 → 403 at verify, no session, no link', async () => {
    const o = await officer([w.district.id], { login: false });
    const m = await mobileOf(o.id);
    const r = await requestOtp(m);
    expect(r.status).toBe(200);
    await setProfile(o.id, { loginEnabled: false });
    const v = await verify({ otpRequestId: r.body.data.otpRequestId, mobile: m, otp: lastSms(m)!.otp });
    expect(v.status).toBe(403);
    expect(v.body.error.code).toBe('LOGIN_DISABLED');
    expect((await prisma.officerProfile.findUniqueOrThrow({ where: { id: o.id } })).userId).toBeNull();
  });

  it('an officer OTP is not a farmer OTP (scope per app); a farmer login on an officer number → 409', async () => {
    const o = await officer([w.district.id], { login: false });
    const m = await mobileOf(o.id);
    const r = await requestOtp(m);
    const v = await verify({ otpRequestId: r.body.data.otpRequestId, mobile: m, otp: lastSms(m)!.otp }, { ...H(), 'X-App-Type': 'farmer' });
    expect(v.status).toBe(422);
    expect(v.body.error.message).toBe('OTP expired. Please resend.');
    expect((await requestOtp(m, { ...H(), 'X-App-Type': 'farmer' })).status).toBe(409);
  });
});

/** The session (refresh family) id of an access token. */
function sessionId(token: string) {
  return (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sid?: string }).sid ?? null;
}

describe('A4 Refresh (officer) and revocation', () => {
  it('returns DASHBOARD with the officer name / language and rotates the tokens', async () => {
    const o = await officer([w.district.id], { login: false });
    const l = await appLogin(await mobileOf(o.id), { language: 'hi' });
    const r = await refresh(l.refreshToken);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      nextScreen: 'DASHBOARD',
      profileStatus: null,
      user: { id: l.userId, appType: 'officer', name: o.name, language: 'hi' },
    });
    expect(r.body.data.refreshToken).not.toBe(l.refreshToken);
    expect((await refresh(l.refreshToken)).status).toBe(401);
  });

  it('suspended / login off → 401 SESSION_REVOKED (officer text) and A1 refuses', async () => {
    const o = await officer([w.district.id], { login: false });
    const m = await mobileOf(o.id);
    const l = await appLogin(m);
    await setProfile(o.id, { status: 'SUSPENDED' });
    const r = await refresh(l.refreshToken);
    expect(r.status).toBe(401);
    expect(r.body.error).toMatchObject({ code: 'SESSION_REVOKED', message: OFFICER_INACTIVE });
    expect((await refresh(l.refreshToken)).body.error).toMatchObject({ code: 'SESSION_REVOKED', message: OFFICER_INACTIVE });
    expect((await requestOtp(m)).body.error.code).toBe('ACCOUNT_INACTIVE');

    const o2 = await officer([w.district.id], { login: false });
    const l2 = await appLogin(await mobileOf(o2.id));
    await setProfile(o2.id, { loginEnabled: false });
    const off = await refresh(l2.refreshToken);
    expect(off.status).toBe(401);
    expect(off.body.error.code).toBe('SESSION_REVOKED');
  });

  it('SCT suspends / turns login off / deactivates & reassigns through the Admin API → every session ends', async () => {
    const o = await officer([w.district.id], { login: false });
    const l = await appLogin(await mobileOf(o.id));
    const res = await call('patch', `/officers/${o.id}/status`, { status: 'SUSPENDED', reason: 'Test suspend' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await refresh(l.refreshToken)).body.error.code).toBe('SESSION_REVOKED');
    expect((await get('/officer/dashboard', l.token)).body.error.code).toBe('SESSION_REVOKED');

    const o2 = await officer([w.district.id], { login: false });
    const l2 = await appLogin(await mobileOf(o2.id));
    expect((await call('patch', `/officers/${o2.id}/status`, { loginEnabled: false })).status).toBe(200);
    expect((await refresh(l2.refreshToken)).body.error.code).toBe('SESSION_REVOKED');

    const o3 = await officer([w.district.id], { login: false });
    const m3 = await mobileOf(o3.id);
    const l3 = await appLogin(m3);
    const replacement = await officer([w.district.id], { login: false });
    const deact = await call('post', `/officers/${o3.id}/deactivate`, { replacementOfficerId: replacement.id, reason: 'Left the company' });
    expect(deact.status, JSON.stringify(deact.body)).toBe(200);
    expect((await refresh(l3.refreshToken)).body.error.code).toBe('SESSION_REVOKED');
    expect((await requestOtp(m3)).body.error).toMatchObject({ code: 'ACCOUNT_INACTIVE', message: OFFICER_INACTIVE });
  });
});

describe('§5.5 force update on /officer', () => {
  afterAll(() => setting('app.officer.minVersion', ''));
  it('an officer app below app.officer.minVersion gets 426 on /officer APIs', async () => {
    const o = await officer([w.district.id]);
    await setting('app.officer.minVersion', '2.0.0');
    const old = await get('/officer/dashboard', o.session!.token).set({ 'X-App-Type': 'officer', 'X-App-Version': '1.9.0' });
    expect(old.status).toBe(426);
    expect(old.body.error.code).toBe('FORCE_UPDATE');
    const fresh = await get('/officer/dashboard', o.session!.token).set({ 'X-App-Type': 'officer', 'X-App-Version': '2.0.0' });
    expect(fresh.status).toBe(200);
  });
});

describe('O1.1 My profile', () => {
  it("returns the caller's own read-only profile with districts, position and counts", async () => {
    const o = await officer([w.district2.id, w.district.id], { designationId: w.designation.id as string });
    const other = await officer([w.district.id]);
    const f1 = await ok('/farmers', { firstName: 'Ram', lastName: `K${uid()}`, mobile: mobile(), villageId: w.village.id });
    const f2 = await ok('/farmers', { firstName: 'Shyam', lastName: `K${uid()}`, mobile: mobile(), villageId: w.village.id });
    const f3 = await ok('/farmers', { firstName: 'Mohan', lastName: `K${uid()}`, mobile: mobile(), villageId: w.village.id });
    await prisma.farmerProfile.updateMany({ where: { id: { in: [f1.id, f2.id] } }, data: { officerId: o.id } });
    await prisma.farmerProfile.update({ where: { id: f3.id }, data: { officerId: other.id } });
    const d1 = await distributor(w, { login: false });
    await prisma.distributorProfile.update({ where: { id: d1.id }, data: { officerId: o.id } });

    const r = await get('/officer/profile', o.session!.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const p = await prisma.officerProfile.findUniqueOrThrow({ where: { id: o.id } });
    expect(r.body.data).toEqual({
      id: o.id,
      name: o.name,
      employeeId: p.employeeId,
      photoUrl: expect.stringContaining('http'),
      position: { id: w.designation.id, name: w.designation.name as string, isActive: true },
      countryCode: '+91',
      mobile: p.mobile,
      email: null,
      dateOfBirth: '1988-02-02',
      address: 'Main Road, Pune 411001',
      associatedDistricts: [
        { id: w.district.id, name: w.district.name },
        { id: w.district2.id, name: w.district2.name },
      ].sort((a, b) => (a.name as string).localeCompare(b.name as string)),
      counts: { assignedFarmers: 2, assignedDistributors: 1 },
      language: null,
    });

    // A deactivated Position is still shown, flagged inactive.
    await prisma.designation.update({ where: { id: w.designation.id }, data: { isActive: false } });
    const again = await get('/officer/profile', o.session!.token);
    expect(again.body.data.position).toEqual({ id: w.designation.id, name: w.designation.name, isActive: false });
    await prisma.designation.update({ where: { id: w.designation.id }, data: { isActive: true } });
  });

  it('not an officer → 403; a suspended officer → 403', async () => {
    const admin = await createUser(null);
    expect((await get('/officer/profile', admin.token)).status).toBe(403);
    const o = await officer([w.district.id]);
    await setProfile(o.id, { status: 'SUSPENDED' });
    expect((await get('/officer/profile', o.session!.token)).status).toBe(403);
  });
});

describe('O1.2 Save language', () => {
  it('saves mr / hi / en (A4 and O1.1 return it); rejects unknown codes; unchanged → no audit', async () => {
    const o = await officer([w.district.id], { login: false });
    const l = await appLogin(await mobileOf(o.id), { language: 'en' });
    const put = (language: string) => api().put(`${P}/officer/profile/language`).set(bearer(l.token)).send({ language });
    const bad = await put('fr');
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0]).toMatchObject({ field: 'body.language', message: 'Choose Marathi, Hindi or English.' });
    const r = await put('hi');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ success: true, message: 'Language updated.', data: { language: 'hi' } });
    expect((await prisma.appAccount.findUniqueOrThrow({ where: { app_userId: { app: 'OFFICER', userId: l.userId } } })).language).toBe(
      'hi',
    );
    expect((await refresh(l.refreshToken)).body.data.user.language).toBe('hi');
    expect((await get('/officer/profile', l.token)).body.data.language).toBe('hi');
    const audits = await prisma.auditLog.count({ where: { entityId: o.id, action: 'OFFICER_UPDATED' } });
    expect(audits).toBe(1);
    expect((await put('hi')).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { entityId: o.id, action: 'OFFICER_UPDATED' } })).toBe(audits);
  });

  it('an officer linked by SCT without an OTP login gets its app account created', async () => {
    const o = await officer([w.district.id]);
    const r = await api().put(`${P}/officer/profile/language`).set(bearer(o.session!.token)).send({ language: 'mr' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await prisma.appAccount.findUnique({ where: { app_userId: { app: 'OFFICER', userId: o.userId! } } })).toMatchObject({
      mobile: await mobileOf(o.id),
      language: 'mr',
    });
  });
});

describe('O1.3 Dashboard', () => {
  let a: TestOfficer;
  let b: TestOfficer;
  const today = todayIst();
  const dayFrom = istStart(today);
  const dayTo = istStart(addDays(today, 1));
  const min = (d: Date, n: number) => new Date(d.getTime() + n * 60_000);

  async function task(officerId: string, status: string, startAt: Date, endAt: Date, completedAt: Date | null = null) {
    return prisma.officerTask.create({
      data: {
        officerId,
        // Only Admin tasks can be cancelled (with a batch id and cancelledAt).
        ...(status === 'CANCELLED'
          ? { source: 'ADMIN_ASSIGNED' as const, batchId: randomUUID(), cancelledAt: new Date() }
          : { source: 'OFFICER_CREATED' as const }),
        title: `Task ${uid()}`,
        description: 'Dashboard test task',
        startAt,
        endAt,
        priorityId: w.priority.id,
        categoryId: w.category.id,
        status: status as never,
        completedAt,
      },
    });
  }
  async function farmerOf(officerId: string, createdAt?: Date) {
    const f = await ok('/farmers', { firstName: 'Ganesh', lastName: `K${uid()}`, mobile: mobile(), villageId: w.village.id });
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { officerId, ...(createdAt ? { createdAt } : {}) } });
    return f.id;
  }
  const enquiry = (officerId: string, status: string) =>
    prisma.farmerEnquiry.create({
      data: {
        officerId,
        personName: 'Vijay',
        mobile: mobile(),
        districtId: w.district.id,
        talukaId: w.taluka.id,
        details: 'Wants to know about soil testing',
        status: status as never,
        ...(status === 'CLOSED' ? { closedAt: new Date(), closingRemarks: 'Not interested any more' } : {}),
      },
    });
  let purposeId: string;
  const visit = (officerId: string, farmerId: string, visitedAt: Date) =>
    prisma.officerVisit.create({
      data: {
        officerId,
        visitType: 'EXISTING_FARMER',
        farmerId,
        purposeId,
        activities: 'Checked the crop condition',
        outcome: 'Advised spraying schedule',
        photos: [],
        latitude: 18.5,
        longitude: 73.8,
        accuracyM: 10,
        locationFlag: 'OK',
        mismatchThresholdM: 500,
        visitedAt,
      },
    });
  const assigned = (officerId: string, farmerId: string, status: string) =>
    prisma.assignedVisit.create({
      data: {
        officerId,
        targetType: 'FARMER',
        farmerId,
        dueDate: new Date(`${today}T00:00:00Z`),
        instructions: 'Visit soon',
        status: status as never,
        ...(status === 'COMPLETED' ? { completedAt: new Date() } : {}),
        ...(status === 'CANCELLED' ? { cancelledAt: new Date() } : {}),
      },
    });
  const priority = (farmerId: string, p: string, followUpStatus: string) =>
    prisma.farmerPriorityRecord.create({
      data: { farmerId, priority: p as never, followUpStatus: followUpStatus as never, markedAt: new Date(), lastActivityAt: new Date() },
    });

  beforeAll(async () => {
    a = await officer([w.district.id], { designationId: w.designation.id as string, name: 'Anil' });
    b = await officer([w.district.id]);
    purposeId = (await prisma.masterValue.findFirstOrThrow({ where: { type: 'visit_purpose_officer', isActive: true } })).id;
  });

  it('empty officer: zero counts, no weekly report', async () => {
    const r = await get('/officer/dashboard', a.session!.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      header: { name: a.name, position: w.designation.name, photoUrl: expect.stringContaining('http'), unreadNotifications: 0 },
      tasks: { today: 0, pending: 0, inProgress: 0, completedToday: 0, overdue: 0 },
      todayWork: [],
      farmers: { total: 0, new: 0, openEnquiries: 0 },
      visits: { thisWeek: 0, assignedPending: 0 },
      criticalFarmersPending: 0,
      assignedDistributors: 0,
      weeklyReport: null,
      lastUpdatedAt: expect.any(String),
    });
  });

  it("counts only the caller's own data with the list rules", async () => {
    // Tasks.
    const t1 = await task(a.id, 'PENDING', min(dayFrom, 1), min(dayTo, -1));
    const t2 = await task(a.id, 'IN_PROGRESS', min(dayFrom, -600), min(dayTo, -2));
    await task(a.id, 'COMPLETED_LATE', min(dayFrom, -900), min(dayFrom, -60), new Date());
    const t4 = await task(a.id, 'COMPLETED', min(dayFrom, 1), min(dayTo, -3), new Date());
    await task(a.id, 'OVERDUE', min(dayFrom, -3000), min(dayFrom, -10));
    await task(a.id, 'CANCELLED', min(dayFrom, 1), min(dayTo, -4));
    await task(a.id, 'PENDING', min(dayTo, 60), min(dayTo, 120));
    await task(a.id, 'COMPLETED', min(dayFrom, -900), min(dayFrom, -60), min(dayFrom, -30));
    await task(b.id, 'PENDING', min(dayFrom, 1), min(dayTo, -1));

    // Farmers (one old, one deleted), enquiries, visits, assigned visits, priorities.
    const fa1 = await farmerOf(a.id);
    const fa2 = await farmerOf(a.id);
    const fa3 = await farmerOf(a.id, new Date(Date.now() - 100 * 86_400_000));
    const gone = await farmerOf(a.id);
    await prisma.farmerProfile.update({ where: { id: gone }, data: { deletedAt: new Date() } });
    const fb = await farmerOf(b.id);
    for (const s of ['OPEN', 'OPEN', 'CLOSED', 'VISITED']) await enquiry(a.id, s);
    await enquiry(b.id, 'OPEN');
    await visit(a.id, fa1, new Date());
    await visit(a.id, fa2, new Date(Date.now() - 60_000));
    await visit(a.id, fa1, new Date(Date.now() - 8 * 86_400_000));
    await visit(b.id, fb, new Date());
    for (const s of ['ASSIGNED', 'NOT_COMPLETED', 'COMPLETED', 'CANCELLED']) await assigned(a.id, fa1, s);
    await assigned(b.id, fb, 'ASSIGNED');
    await priority(fa1, 'HIGH', 'PENDING');
    await priority(fa2, 'CRITICAL', 'FOLLOW_UP_DONE');
    await priority(fa3, 'CRITICAL', 'PENDING');
    await priority(gone, 'CRITICAL', 'PENDING');
    await priority(fb, 'CRITICAL', 'PENDING');

    // Distributors (one deleted, one of B).
    for (const [officerId, deletedAt] of [
      [a.id, new Date()],
      [a.id, null],
      [a.id, null],
      [b.id, null],
    ] as const) {
      const d = await distributor(w, { login: false });
      await prisma.distributorProfile.update({ where: { id: d.id }, data: { officerId, deletedAt } });
    }

    // Weekly reports: the latest one wins.
    await prisma.weeklyReport.create({
      data: {
        officerId: a.id,
        fileKeys: ['uploads/wr/test.pdf'],
        status: 'REVIEWED',
        reviewedAt: new Date(),
        submittedAt: new Date(Date.now() - 7 * 86_400_000),
      },
    });
    const latest = await prisma.weeklyReport.create({
      data: {
        officerId: a.id,
        fileKeys: ['uploads/wr/test.pdf'],
        status: 'CLARIFICATION_REQUIRED',
        clarificationAt: new Date(),
        submittedAt: new Date(Date.now() - 86_400_000),
      },
    });
    await prisma.weeklyReport.create({ data: { officerId: b.id, fileKeys: ['uploads/wr/test.pdf'], status: 'SUBMITTED' } });

    // Notifications: two unread Officer-app items, one read, one of another user.
    const note = (userId: string, readAt: Date | null = null) =>
      prisma.notification.create({ data: { userId, type: 'OFFICER_TASK_ASSIGNED', title: 'Task', message: 'New task', readAt } });
    await note(a.userId!);
    await note(a.userId!);
    await note(a.userId!, new Date());
    await note(b.userId!);

    const days = await getSetting<number>('farmer.newBadgeDays');
    const r = await get('/officer/dashboard', a.session!.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      header: { name: a.name, unreadNotifications: 2 },
      tasks: { today: 3, pending: 2, inProgress: 1, completedToday: 2, overdue: 1 },
      todayWork: [
        { taskId: t4.id, status: 'COMPLETED', endAt: t4.endAt.toISOString() },
        { taskId: t2.id, status: 'IN_PROGRESS', endAt: t2.endAt.toISOString() },
        { taskId: t1.id, title: t1.title, status: 'PENDING', endAt: t1.endAt.toISOString() },
      ],
      farmers: { total: 3, new: days > 0 ? 2 : 0, openEnquiries: 2 },
      visits: { thisWeek: 2, assignedPending: 2 },
      criticalFarmersPending: 2,
      assignedDistributors: 2,
      weeklyReport: { lastSubmittedAt: latest.submittedAt.toISOString(), status: 'CLARIFICATION_REQUIRED' },
    });

    // B sees only its own figures.
    const rb = await get('/officer/dashboard', b.session!.token);
    expect(rb.body.data).toMatchObject({
      header: { unreadNotifications: 1 },
      tasks: { today: 1, pending: 1, inProgress: 0, completedToday: 0, overdue: 0 },
      farmers: { total: 1, openEnquiries: 1 },
      visits: { thisWeek: 1, assignedPending: 1 },
      criticalFarmersPending: 1,
      assignedDistributors: 1,
      weeklyReport: { status: 'SUBMITTED' },
    });
  });
});
