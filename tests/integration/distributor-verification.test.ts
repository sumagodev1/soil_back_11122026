import { afterAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';

/** Step 12: Distributor business profile, Profile Verification and change requests (Admin Panel §8.3; D1.1–D1.7). */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PDF = Buffer.from('%PDF-1.4\n%test\n');
const digits = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '1');
const mobile = () => `9${digits()}`;

async function upload(s: Session, purpose: string, fileName: string, mimeType: string, bytes: Buffer) {
  const pre = await api().post(`${P}/uploads/presign`).set(bearer(s.token)).send({ purpose, fileName, mimeType, sizeBytes: bytes.length });
  expect(pre.status).toBe(200);
  const put = await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', mimeType).send(bytes);
  expect(put.status).toBe(200);
  return pre.body.data.fileKey as string;
}
const call = (s: Session, method: 'get' | 'post' | 'put', path: string, body?: object) => {
  const r = api()[method](`${P}${path}`).set(bearer(s.token));
  return body ? r.send(body) : r;
};
async function ok<T = { id: string; [k: string]: unknown }>(s: Session, path: string, body: Record<string, unknown>): Promise<T> {
  const res = await call(s, 'post', path, body);
  if (res.status !== 201) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}

// The products test allows at most 50 active tiers: retire this file's tiers when done.
const ownTierIds: string[] = [];
afterAll(async () => {
  if (ownTierIds.length) await prisma.tier.updateMany({ where: { id: { in: ownTierIds } }, data: { isActive: false } });
});

/** Villages and a top tier (directly under the SCT Main Company) of our own. */
async function setup(admin: Session) {
  const s = uid();
  const state = await ok(admin, '/locations', { level: 'STATE', name: `VState ${s}` });
  const district = await ok(admin, '/locations', { parentId: state.id, level: 'DISTRICT', name: `VDistrict ${s}` });
  const taluka = await ok(admin, '/locations', { parentId: district.id, level: 'TALUKA', name: `VTaluka ${s}` });
  const village = await ok(admin, '/locations', { parentId: taluka.id, level: 'VILLAGE', name: `VVillage ${s}` });
  const village2 = await ok(admin, '/locations', { parentId: taluka.id, level: 'VILLAGE', name: `VVillage2 ${s}` });
  const tier = await ok(admin, '/tiers', { code: `TOP_${s.toUpperCase()}`, name: `Top ${s}`, areaLevel: 'DISTRICT' });
  ownTierIds.push(tier.id as string);
  return { district, village, village2, tier, names: { village: `VVillage ${s}`, taluka: `VTaluka ${s}` } };
}
type Env = Awaited<ReturnType<typeof setup>>;

/** A distributor account with an app login (DISTRIBUTOR role, linked user). */
async function distributor(admin: Session, env: Env, creator: Session = admin) {
  const m = mobile();
  const profile = await ok<{ id: string; code: string; mobile: string }>(creator, '/distributors', {
    businessName: `Green Agro ${uid()}`,
    ownerName: 'Sunil More',
    mobile: m,
    tierId: env.tier.id,
    areaIds: [env.district.id],
  });
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call(admin, 'put', `/distributors/${profile.id}/user`, { userId })).status).toBe(200);
  return { profile, session, userId, mobile: m };
}

async function completeDraft(s: Session, villageId: string, extra: Record<string, unknown> = {}) {
  return {
    ownerName: 'Sunil More',
    dateOfBirth: '1985-04-12',
    familyMobile: `8${digits()}`,
    selfPhotoKey: await upload(s, 'DIST_SELF_PHOTO', 'me.png', 'image/png', PNG),
    shopPhotoKey: await upload(s, 'DIST_SHOP_PHOTO', 'shop.png', 'image/png', PNG),
    additionalPhotoKeys: [await upload(s, 'DIST_OFFICE_PHOTO', 'office.png', 'image/png', PNG)],
    licenseNumber: 'MH-FERT-2021-1234',
    licenseDocKey: await upload(s, 'DIST_LICENSE_DOC', 'license.pdf', 'application/pdf', PDF),
    addressLine: 'Shop 4, Market Yard',
    villageId,
    pinCode: '413001',
    mapAddress: 'Market Yard, Solapur',
    latitude: 17.6599,
    longitude: 75.9064,
    isSctVedicUser: true,
    offices: [{ name: 'Branch', address: 'Station Road, Solapur' }],
    ...extra,
  };
}

/** A distributor whose profile is submitted and approved by the Super Admin. */
async function approvedDistributor(admin: Session, env: Env, creator: Session = admin) {
  const d = await distributor(admin, env, creator);
  expect((await call(d.session, 'put', '/distributor/profile/draft', await completeDraft(d.session, env.village.id))).status).toBe(200);
  expect((await call(d.session, 'post', '/distributor/profile/submit', {})).status).toBe(200);
  expect((await call(admin, 'post', `/profile-verifications/${d.profile.id}/approve`, {})).body.data.verificationStatus).toBe('APPROVED');
  return d;
}

const DECIDE = { 'distributors:list': 'ALL', 'distributors:view': 'ALL' } as const;

describe('Distributor profile verification (step 12)', () => {
  it('draft → submit (422 lists missing) → pending blocks edits → reject with remarks → resubmit → approve', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const d = await distributor(admin, env);
    const app = (method: 'get' | 'post' | 'put', path: string, body?: object) => call(d.session, method, `/distributor${path}`, body);

    const start = await app('get', '/profile');
    expect(start.status).toBe(200);
    expect(start.body.data).toMatchObject({ verificationStatus: 'NOT_STARTED', mobile: d.mobile, offices: [], fieldOfficers: [] });
    expect(start.body.data.missing).toEqual(expect.arrayContaining(['dateOfBirth', 'licenseDocKey', 'villageId', 'isSctVedicUser']));

    // Field rules: 18+, family mobile ≠ registered mobile, map pin pair, sensitive keys allowed before approval.
    const under18 = await app('put', '/profile/draft', { dateOfBirth: `${new Date().getFullYear() - 10}-01-01` });
    expect(under18.status).toBe(422);
    expect(under18.body.error.details[0]).toMatchObject({ field: 'body.dateOfBirth', message: 'Must be 18 or older' });
    const sameMobile = await app('put', '/profile/draft', { familyMobile: d.mobile });
    expect(sameMobile.status).toBe(422);
    expect(sameMobile.body.error.details[0].field).toBe('body.familyMobile');
    expect((await app('put', '/profile/draft', { latitude: 17.6 })).status).toBe(422);
    expect((await app('put', '/profile/draft', { pinCode: '013001' })).status).toBe(422);
    expect((await app('put', '/profile/draft', { landArea: 2.5 })).status).toBe(422); // needs the unit
    expect((await app('put', '/profile/draft', { villageId: env.district.id })).status).toBe(422);

    const partial = await app('put', '/profile/draft', {
      ownerName: 'Sunil More',
      dateOfBirth: '1985-04-12',
      businessName: 'Green Agro Traders',
    });
    expect(partial.status).toBe(200);
    expect(partial.body.data).toMatchObject({ verificationStatus: 'DRAFT', dateOfBirth: '1985-04-12', businessName: 'Green Agro Traders' });

    const incomplete = await app('post', '/profile/submit', {});
    expect(incomplete.status).toBe(422);
    const missing = incomplete.body.error.details.map((x: { field: string }) => x.field);
    expect(missing).toEqual(
      expect.arrayContaining(['familyMobile', 'selfPhotoKey', 'shopPhotoKey', 'licenseNumber', 'licenseDocKey', 'pinCode']),
    );
    expect(missing).not.toContain('ownerName');

    const draft = await completeDraft(d.session, env.village.id);
    const saved = await app('put', '/profile/draft', draft);
    expect(saved.status).toBe(200);
    expect(saved.body.data.missing).toEqual([]);
    expect(saved.body.data.village).toMatchObject({
      id: env.village.id,
      path: expect.stringContaining(`${env.names.village}, ${env.names.taluka}`),
    });
    // Files are attached to the profile.
    expect(await prisma.storedFile.count({ where: { refType: 'distributor', refId: d.profile.id, status: 'ATTACHED' } })).toBe(4);
    // Saving again with the same keys does not attach them twice.
    expect((await app('put', '/profile/draft', { ...draft, addressLine: 'Shop 5, Market Yard' })).status).toBe(200);

    const submitted = await app('post', '/profile/submit', {});
    expect(submitted.status).toBe(200);
    expect(submitted.body.data).toMatchObject({ verificationStatus: 'PENDING_VERIFICATION', history: [{ action: 'SUBMITTED' }] });
    expect(submitted.body.data.submittedAt).toBeTruthy();
    const snap = await prisma.distributorVerification.findFirstOrThrow({ where: { distributorId: d.profile.id, action: 'SUBMITTED' } });
    expect(snap.snapshot).toMatchObject({ licenseNumber: 'MH-FERT-2021-1234', addressLine: 'Shop 5, Market Yard' });

    // Pending: the distributor cannot save or submit.
    const blocked = await app('put', '/profile/draft', { ownerName: 'Sunil Kumar More' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toBe('Your profile is under verification');
    expect((await app('post', '/profile/submit', {})).status).toBe(409);
    const notApproved = await app('put', '/profile', { email: 'x@example.com' });
    expect(notApproved.status).toBe(403);
    expect(notApproved.body.error).toMatchObject({
      code: 'PROFILE_NOT_APPROVED',
      details: [{ field: 'profileStatus', message: 'PENDING_VERIFICATION' }],
    });

    // The queue lists it (Pending Verification by default).
    const queue = await call(admin, 'get', `/profile-verifications?search=${d.profile.code}`);
    expect(queue.status).toBe(200);
    expect(queue.body.data).toHaveLength(1);
    expect(queue.body.data[0]).toMatchObject({
      id: d.profile.id,
      verificationStatus: 'PENDING_VERIFICATION',
      tier: { id: env.tier.id },
      village: { id: env.village.id },
      hasPendingChangeRequest: false,
    });
    expect(queue.body.meta).toMatchObject({ page: 1, total: 1 });

    const approver = await createUser({ ...DECIDE, 'distributors:approve': 'ALL' });
    const rejecter = await createUser({ ...DECIDE, 'distributors:reject': 'ALL' });
    const verify = (s: Session, action: 'approve' | 'reject', body: object = {}) =>
      call(s, 'post', `/profile-verifications/${d.profile.id}/${action}`, body);

    // Reject needs distributors:reject and remarks (5–500).
    expect((await verify(approver, 'reject', { remarks: 'License copy is blurred' })).status).toBe(403);
    expect((await verify(rejecter, 'reject', {})).status).toBe(422);
    expect((await verify(rejecter, 'reject', { remarks: 'bad' })).status).toBe(422);
    const rejected = await verify(rejecter, 'reject', { remarks: 'License copy is blurred' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data).toMatchObject({ verificationStatus: 'REJECTED', verificationRemarks: 'License copy is blurred' });
    expect(rejected.body.data.history[0]).toMatchObject({
      action: 'REJECTED',
      remarks: 'License copy is blurred',
      actorName: expect.any(String),
    });
    expect(await prisma.notification.count({ where: { userId: d.userId, type: 'DISTRIBUTOR_REJECTED' } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityId: d.profile.id, action: 'DISTRIBUTOR_PROFILE_REJECTED' } })).toBe(1);
    expect((await verify(approver, 'approve')).status).toBe(400); // not pending any more

    // Resubmit: the remarks stay visible until the next submit.
    const fix = await app('put', '/profile/draft', {
      licenseDocKey: await upload(d.session, 'DIST_LICENSE_DOC', 'clear.pdf', 'application/pdf', PDF),
    });
    expect(fix.body.data).toMatchObject({ verificationStatus: 'DRAFT', verificationRemarks: 'License copy is blurred' });
    const resubmitted = await app('post', '/profile/submit', {});
    expect(resubmitted.body.data).toMatchObject({ verificationStatus: 'PENDING_VERIFICATION', verificationRemarks: null });

    // Approve needs distributors:approve; a stale copy is refused.
    expect((await verify(rejecter, 'approve')).status).toBe(403);
    expect((await verify(approver, 'approve', { expectedUpdatedAt: '2020-01-01T00:00:00.000Z' })).status).toBe(409);
    const approved = await verify(approver, 'approve', { expectedUpdatedAt: resubmitted.body.data.updatedAt });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      verificationStatus: 'APPROVED',
      verificationRemarks: null,
      approvedBy: `Test ${approver.user.username.slice(5)}`,
    });
    expect(approved.body.data.approvedAt).toBeTruthy();
    expect(approved.body.data.history.map((h: { action: string }) => h.action)).toEqual(['APPROVED', 'SUBMITTED', 'REJECTED', 'SUBMITTED']);
    expect(await prisma.notification.count({ where: { userId: d.userId, type: 'DISTRIBUTOR_APPROVED' } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityId: d.profile.id, action: 'DISTRIBUTOR_PROFILE_APPROVED' } })).toBe(1);
    // Account status is independent.
    expect(approved.body.data.accountStatus).toBe('PENDING_ACTIVATION');

    const approvedList = await call(admin, 'get', `/profile-verifications?status=APPROVED&search=${d.profile.code}`);
    expect(approvedList.body.data.map((x: { id: string }) => x.id)).toEqual([d.profile.id]);
  });

  it('field officer mobiles are unique across distributors (check-mobile and on save)', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const d1 = await distributor(admin, env);
    const d2 = await distributor(admin, env);
    const m = mobile();

    expect(
      (await call(d1.session, 'put', '/distributor/profile/draft', { fieldOfficers: [{ name: 'Ramesh Patil', mobile: m }] })).status,
    ).toBe(422); // not appointed
    const saved = await call(d1.session, 'put', '/distributor/profile/draft', {
      fieldOfficerAppointed: true,
      fieldOfficers: [{ name: 'Ramesh Patil', mobile: `+91 ${m}` }],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data.fieldOfficers).toMatchObject([{ name: 'Ramesh Patil', mobile: m }]);

    const check = (s: Session, mob: string) => call(s, 'post', '/distributor/profile/field-officers/check-mobile', { mobile: mob });
    expect((await check(d2.session, m)).body.data).toMatchObject({ available: false });
    expect((await check(d2.session, d2.mobile)).body.data).toMatchObject({ available: false });
    expect((await check(d2.session, mobile())).body.data).toMatchObject({ available: true });
    expect((await check(d1.session, m)).body.data).toMatchObject({ available: true, message: 'Already one of your field officers' });
    expect((await check(d1.session, '12345')).status).toBe(422);

    const taken = await call(d2.session, 'put', '/distributor/profile/draft', {
      fieldOfficerAppointed: true,
      fieldOfficers: [{ name: 'Other', mobile: m }],
    });
    expect(taken.status).toBe(409);
    expect(taken.body.error.details[0].field).toBe('body.fieldOfficers.0.mobile');
    const own = await call(d2.session, 'put', '/distributor/profile/draft', {
      fieldOfficerAppointed: true,
      fieldOfficers: [{ name: 'Self', mobile: d2.mobile }],
    });
    expect(own.status).toBe(422);
    const twice = mobile();
    expect(
      (
        await call(d2.session, 'put', '/distributor/profile/draft', {
          fieldOfficerAppointed: true,
          fieldOfficers: [
            { name: 'One', mobile: twice },
            { name: 'Two', mobile: twice },
          ],
        })
      ).status,
    ).toBe(422);

    // Re-saving d1's list keeps its own mobile; once d1 drops it, d2 may use it.
    expect(
      (await call(d1.session, 'put', '/distributor/profile/draft', { fieldOfficers: [{ name: 'Ramesh P.', mobile: m }] })).status,
    ).toBe(200);
    expect((await call(d1.session, 'put', '/distributor/profile/draft', { fieldOfficerAppointed: false, fieldOfficers: [] })).status).toBe(
      200,
    );
    expect(
      (
        await call(d2.session, 'put', '/distributor/profile/draft', {
          fieldOfficerAppointed: true,
          fieldOfficers: [{ name: 'Other', mobile: m }],
        })
      ).status,
    ).toBe(200);

    // Submitting with "appointed" but no field officer lists it as missing.
    expect(
      (
        await call(
          d1.session,
          'put',
          '/distributor/profile/draft',
          await completeDraft(d1.session, env.village.id, { fieldOfficerAppointed: true }),
        )
      ).status,
    ).toBe(200);
    const sub = await call(d1.session, 'post', '/distributor/profile/submit', {});
    expect(sub.status).toBe(422);
    expect(sub.body.error.details).toEqual([{ field: 'fieldOfficers', message: 'Add at least one field officer' }]);
  });

  it('after approval: direct edits of non-sensitive fields, change requests for sensitive ones', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const d = await approvedDistributor(admin, env);
    const app = (method: 'get' | 'post' | 'put', path: string, body?: object) => call(d.session, method, `/distributor${path}`, body);
    const before = (await app('get', '/profile')).body.data;

    const refused = await app('put', '/profile', { businessName: 'Renamed', email: 'sunil@example.com' });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toEqual([{ field: 'body.businessName', message: 'Use a change request to change this field' }]);
    expect((await app('put', '/profile/draft', { email: 'sunil@example.com' })).status).toBe(409);

    const acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
    const crop = await ok(admin, '/crops', { name: `Cotton ${uid()}` });
    const twoOffices = await app('put', '/profile', {
      offices: [
        { name: 'Branch 1', address: 'Station Road, Solapur' },
        { name: 'Branch 2', address: 'Akkalkot Road, Solapur' },
      ],
    });
    expect(twoOffices.status).toBe(422);
    expect(twoOffices.body.error.details).toEqual([{ field: 'body.offices', message: 'Only one office can be added' }]);
    const edited = await app('put', '/profile', {
      email: 'sunil@example.com',
      landArea: 2.5,
      landUnitId: acre.id,
      cropIds: [crop.id],
      offices: [{ name: 'Branch 1', address: 'Station Road, Solapur' }],
    });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({
      verificationStatus: 'APPROVED',
      email: 'sunil@example.com',
      landArea: 2.5,
      landUnit: { id: acre.id, name: 'Acre' },
      crops: [{ id: crop.id }],
      offices: [{ name: 'Branch 1' }],
    });
    expect((await app('put', '/profile', { ownerName: null })).status).toBe(422);
    expect(await prisma.auditLog.count({ where: { entityId: d.profile.id, action: 'DISTRIBUTOR_PROFILE_UPDATED' } })).toBe(1);
    // A profile saved before the one-office rule keeps (and shows) all its offices; edits that leave offices alone still work.
    const legacy = await prisma.distributorOffice.create({
      data: { distributorId: d.profile.id, name: 'Branch 2', address: 'Akkalkot Road, Solapur', sortOrder: 2 },
    });
    expect((await app('get', '/profile')).body.data.offices).toMatchObject([{ name: 'Branch 1' }, { name: 'Branch 2' }]);
    expect((await app('put', '/profile', { email: 'sunil.more@example.com' })).status).toBe(200);
    await prisma.distributorOffice.delete({ where: { id: legacy.id } });

    // Change request: one pending at a time; old values stay until approved.
    const newDoc = await upload(d.session, 'DIST_LICENSE_DOC', 'new-license.pdf', 'application/pdf', PDF);
    expect((await app('post', '/profile/change-requests', { changes: {} })).status).toBe(422);
    expect((await app('post', '/profile/change-requests', { changes: { email: 'x@example.com' } })).status).toBe(422);
    expect((await app('post', '/profile/change-requests', { changes: { businessName: before.businessName } })).status).toBe(400);
    const cr = await app('post', '/profile/change-requests', {
      changes: { businessName: 'Green Agro Traders LLP', licenseDocKey: newDoc, gstin: '27abcde1234f1z5' },
      note: 'Firm converted to an LLP',
    });
    expect(cr.status).toBe(201);
    expect(cr.body.data).toMatchObject({
      status: 'PENDING',
      note: 'Firm converted to an LLP',
      fields: ['businessName', 'licenseDocKey', 'gstin'],
      changes: { businessName: 'Green Agro Traders LLP', licenseDocKey: newDoc, gstin: '27ABCDE1234F1Z5' },
      previous: { businessName: before.businessName, licenseDocKey: before.licenseDocKey, gstin: null },
    });
    expect((await prisma.storedFile.findUniqueOrThrow({ where: { key: newDoc } })).refType).toBe('distributor_change_request');
    expect((await app('post', '/profile/change-requests', { changes: { pinCode: '411001' } })).status).toBe(409);
    const during = (await app('get', '/profile')).body.data;
    expect(during).toMatchObject({ businessName: before.businessName, pendingChangeRequestId: cr.body.data.id });

    // Admin side: list, view, reject (remarks, distributors:reject).
    const list = await call(admin, 'get', `/profile-change-requests?distributorId=${d.profile.id}`);
    expect(list.body.data.map((x: { id: string }) => x.id)).toEqual([cr.body.data.id]);
    expect(list.body.data[0].distributor).toMatchObject({ id: d.profile.id, code: d.profile.code });
    expect(
      (await call(admin, 'get', `/profile-verifications?status=APPROVED&search=${d.profile.code}`)).body.data[0].hasPendingChangeRequest,
    ).toBe(true);
    expect((await call(admin, 'get', `/profile-change-requests/${cr.body.data.id}`)).body.data.previous.businessName).toBe(
      before.businessName,
    );
    const approver = await createUser({ ...DECIDE, 'distributors:approve': 'ALL' });
    const rejecter = await createUser({ ...DECIDE, 'distributors:reject': 'ALL' });
    const decide = (s: Session, id: string, action: 'approve' | 'reject', body: object = {}) =>
      call(s, 'post', `/profile-change-requests/${id}/${action}`, body);
    expect((await decide(approver, cr.body.data.id, 'reject', { remarks: 'Upload the LLP deed' })).status).toBe(403);
    expect((await decide(rejecter, cr.body.data.id, 'reject', {})).status).toBe(422);
    const rej = await decide(rejecter, cr.body.data.id, 'reject', { remarks: 'Upload the LLP deed' });
    expect(rej.body.data).toMatchObject({ status: 'REJECTED', remarks: 'Upload the LLP deed', decidedBy: expect.any(String) });
    expect(await prisma.notification.count({ where: { userId: d.userId, type: 'DISTRIBUTOR_CHANGE_REJECTED' } })).toBe(1);
    expect((await app('get', '/profile')).body.data.businessName).toBe(before.businessName);
    expect((await decide(approver, cr.body.data.id, 'approve')).status).toBe(400);

    // A new request moving the address: approve (stale copy refused) applies it.
    const move = await app('post', '/profile/change-requests', {
      changes: { villageId: env.village2.id, pinCode: '413002', latitude: 17.7, longitude: 75.95 },
    });
    expect(move.status).toBe(201);
    expect(move.body.data.villages.map((v: { id: string }) => v.id).sort()).toEqual([env.village.id, env.village2.id].sort());
    expect((await decide(approver, move.body.data.id, 'approve', { expectedUpdatedAt: '2020-01-01T00:00:00.000Z' })).status).toBe(409);
    expect((await decide(rejecter, move.body.data.id, 'approve')).status).toBe(403);
    const appr = await decide(approver, move.body.data.id, 'approve', { expectedUpdatedAt: move.body.data.updatedAt });
    expect(appr.status).toBe(200);
    expect(appr.body.data.status).toBe('APPROVED');
    const after = (await app('get', '/profile')).body.data;
    expect(after).toMatchObject({
      village: { id: env.village2.id },
      pinCode: '413002',
      latitude: 17.7,
      longitude: 75.95,
      verificationStatus: 'APPROVED',
    });
    expect(after.pendingChangeRequestId).toBeNull();
    expect(await prisma.notification.count({ where: { userId: d.userId, type: 'DISTRIBUTOR_CHANGE_APPROVED' } })).toBe(1);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: move.body.data.id, action: 'DISTRIBUTOR_CHANGE_APPROVED' } });
    expect(audit.oldValues).toMatchObject({ villageId: env.village.id, pinCode: '413001' });
    expect(audit.newValues).toMatchObject({ villageId: env.village2.id, pinCode: '413002', status: 'APPROVED' });

    // Cancel own pending request.
    const third = await app('post', '/profile/change-requests', { changes: { mapAddress: 'Near the bus stand' } });
    const cancelled = await app('post', `/profile/change-requests/${third.body.data.id}/cancel`);
    expect(cancelled.body.data.status).toBe('CANCELLED');
    expect((await app('post', `/profile/change-requests/${third.body.data.id}/cancel`)).status).toBe(400);
    const mine = await app('get', '/profile/change-requests');
    expect(mine.body.data.map((x: { status: string }) => x.status)).toEqual(['CANCELLED', 'APPROVED', 'REJECTED']);
    expect(mine.body.meta.total).toBe(3);
    // Another (approved) distributor cannot cancel it (not found among its own).
    const other = await approvedDistributor(admin, env);
    expect((await call(other.session, 'post', `/distributor/profile/change-requests/${move.body.data.id}/cancel`)).status).toBe(404);
  });

  it('admin direct correction is audited with old / new values; files open only for the owner and distributors:view', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const d = await approvedDistributor(admin, env);
    const profile = (await call(admin, 'get', `/profile-verifications/${d.profile.id}`)).body.data;

    const viewer = await createUser({ 'distributors:view': 'ALL' });
    const correct = (s: Session, body: object) => call(s, 'put', `/distributors/${d.profile.id}/business-profile`, body);
    expect((await correct(viewer, { pinCode: '411001' })).status).toBe(403);
    expect((await correct(admin, { pinCode: '411001', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' })).status).toBe(409);
    expect((await correct(admin, { status: 'APPROVED' })).status).toBe(422);
    const photo = await upload(admin, 'DIST_SHOP_PHOTO', 'shop2.png', 'image/png', PNG);
    const fixed = await correct(admin, {
      businessName: 'Green Agro (Solapur)',
      pinCode: '411001',
      shopPhotoKey: photo,
      expectedUpdatedAt: profile.updatedAt,
    });
    expect(fixed.status).toBe(200);
    expect(fixed.body.data).toMatchObject({
      businessName: 'Green Agro (Solapur)',
      pinCode: '411001',
      shopPhotoKey: photo,
      verificationStatus: 'APPROVED',
    });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: d.profile.id, action: 'DISTRIBUTOR_PROFILE_CORRECTED' } });
    expect(log.oldValues).toEqual({ businessName: profile.businessName, pinCode: '413001', shopPhotoKey: profile.shopPhotoKey });
    expect(log.newValues).toEqual({ businessName: 'Green Agro (Solapur)', pinCode: '411001', shopPhotoKey: photo });
    // An approved profile stays complete.
    expect((await correct(admin, { licenseNumber: null })).status).toBe(422);

    // File access: the license document opens for its owner and distributors:view, not for another distributor.
    const fileUrl = (s: Session, key: string) => call(s, 'get', `/files/url?fileKey=${encodeURIComponent(key)}`);
    const other = await distributor(admin, env);
    expect((await fileUrl(other.session, profile.licenseDocKey)).status).toBe(404);
    expect((await fileUrl(viewer, profile.licenseDocKey)).status).toBe(200);
    expect((await fileUrl(d.session, profile.licenseDocKey)).status).toBe(200);
    // The admin-uploaded shop photo opens for the distributor it belongs to.
    expect((await fileUrl(d.session, photo)).status).toBe(200);
    expect((await fileUrl(other.session, photo)).status).toBe(404);
  });

  it('PROFILE_NOT_APPROVED: direct edit and change requests answer 403 until approval; draft / submit keep their rules', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const d = await distributor(admin, env);
    const app = (method: 'get' | 'post' | 'put', path: string, body?: object) => call(d.session, method, `/distributor${path}`, body);
    const expectNotApproved = (
      res: { status: number; body: { error: { code: string; message: string; details: unknown } } },
      status: string,
    ) => {
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        code: 'PROFILE_NOT_APPROVED',
        message: 'Your profile is not approved yet.',
        details: [{ field: 'profileStatus', message: status }],
      });
    };

    expectNotApproved(await app('put', '/profile', { email: 'x@example.com' }), 'NOT_STARTED');
    expectNotApproved(await app('get', '/profile/change-requests'), 'NOT_STARTED');
    expectNotApproved(await app('post', '/profile/change-requests', { changes: { pinCode: '411001' } }), 'NOT_STARTED');
    expectNotApproved(await app('post', '/profile/change-requests/00000000-0000-4000-8000-000000000000/cancel'), 'NOT_STARTED');
    // Not gated: the profile, the draft, submit (422 / 409 rules) and check-mobile.
    expect((await app('get', '/profile')).status).toBe(200);
    expect((await app('put', '/profile/draft', { ownerName: 'Sunil More' })).status).toBe(200);
    expectNotApproved(await app('get', '/profile/change-requests'), 'DRAFT');
    expect((await app('post', '/profile/submit', {})).status).toBe(422);
    expect((await app('post', '/profile/field-officers/check-mobile', { mobile: mobile() })).status).toBe(200);
    // Owner name: 2–100 characters (firm name stays 2–150).
    expect((await app('put', '/profile/draft', { ownerName: 'A'.repeat(101) })).status).toBe(422);
    expect((await app('put', '/profile/draft', { ownerName: 'A'.repeat(100), businessName: 'B'.repeat(150) })).status).toBe(200);

    expect((await app('put', '/profile/draft', await completeDraft(d.session, env.village.id))).status).toBe(200);
    expect((await app('post', '/profile/submit', {})).status).toBe(200);
    expectNotApproved(await app('post', '/profile/change-requests', { changes: { pinCode: '411001' } }), 'PENDING_VERIFICATION');
    expect((await call(admin, 'post', `/profile-verifications/${d.profile.id}/reject`, { remarks: 'Photo is blurred' })).status).toBe(200);
    expectNotApproved(await app('get', '/profile/change-requests'), 'REJECTED');
    expect((await app('post', '/profile/submit', {})).status).toBe(200);
    expect((await call(admin, 'post', `/profile-verifications/${d.profile.id}/approve`, {})).status).toBe(200);
    expect((await app('get', '/profile/change-requests')).status).toBe(200);
    expect((await app('put', '/profile', { email: 'sunil@example.com' })).status).toBe(200);
  });

  it('change requests show the live values and refuse a decision when the profile changed since (expectedProfileUpdatedAt)', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const d = await approvedDistributor(admin, env);
    const app = (method: 'get' | 'post' | 'put', path: string, body?: object) => call(d.session, method, `/distributor${path}`, body);
    const before = (await app('get', '/profile')).body.data;

    const cr = await app('post', '/profile/change-requests', { changes: { businessName: 'Green Agro LLP', pinCode: '413005' } });
    expect(cr.status).toBe(201);
    expect(cr.body.data).toMatchObject({
      previous: { businessName: before.businessName, pinCode: '413001' },
      current: { businessName: before.businessName, pinCode: '413001' },
      profileUpdatedAt: before.updatedAt,
    });
    expect(Object.keys(cr.body.data.current).sort()).toEqual(['businessName', 'pinCode']);

    // An administrator corrects the firm name: `current` shows it, `previous` keeps the request-time value.
    const fixed = await call(admin, 'put', `/distributors/${d.profile.id}/business-profile`, {
      businessName: 'Green Agro (Solapur)',
      expectedUpdatedAt: before.updatedAt,
    });
    expect(fixed.status).toBe(200);
    const seen = (await call(admin, 'get', `/profile-change-requests/${cr.body.data.id}`)).body.data;
    expect(seen).toMatchObject({
      previous: { businessName: before.businessName },
      current: { businessName: 'Green Agro (Solapur)', pinCode: '413001' },
      profileUpdatedAt: fixed.body.data.updatedAt,
      distributor: { id: d.profile.id, code: d.profile.code, businessName: 'Green Agro (Solapur)' },
    });
    expect(Object.keys(seen.distributor).sort()).toEqual(['businessName', 'code', 'id', 'mobile', 'ownerName']);
    const listed = (await call(admin, 'get', `/profile-change-requests?distributorId=${d.profile.id}`)).body.data[0];
    expect(listed).toMatchObject({ current: seen.current, profileUpdatedAt: seen.profileUpdatedAt });

    // Approving or rejecting with the profile updatedAt seen before the correction → 409; nothing changes.
    const decide = (action: 'approve' | 'reject', body: object) =>
      call(admin, 'post', `/profile-change-requests/${cr.body.data.id}/${action}`, body);
    for (const [action, body] of [
      ['approve', {}],
      ['reject', { remarks: 'Not this time' }],
    ] as const) {
      const stale = await decide(action, {
        ...body,
        expectedUpdatedAt: cr.body.data.updatedAt,
        expectedProfileUpdatedAt: before.updatedAt,
      });
      expect(stale.status).toBe(409);
      expect(stale.body.error.message).toBe(
        "The distributor's profile changed since you opened this request. Reload it and check the current values.",
      );
    }
    expect((await decide('approve', { expectedProfileUpdatedAt: 'yesterday' })).status).toBe(422);
    expect((await call(admin, 'get', `/profile-change-requests/${cr.body.data.id}`)).body.data.status).toBe('PENDING');
    expect((await app('get', '/profile')).body.data.businessName).toBe('Green Agro (Solapur)');

    // With the current profile updatedAt the approval goes through.
    const ok = await decide('approve', { expectedUpdatedAt: seen.updatedAt, expectedProfileUpdatedAt: seen.profileUpdatedAt });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'APPROVED', current: { businessName: 'Green Agro LLP', pinCode: '413005' } });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: cr.body.data.id, action: 'DISTRIBUTOR_CHANGE_APPROVED' } });
    expect(audit.oldValues).toMatchObject({ businessName: 'Green Agro (Solapur)', pinCode: '413001' });
    expect(await prisma.notification.count({ where: { userId: d.userId, type: 'DISTRIBUTOR_CHANGE_APPROVED' } })).toBe(1);

    // A moved map pin / village: `current` carries numbers and its village is labelled.
    const move = await app('post', '/profile/change-requests', {
      changes: { villageId: env.village2.id, latitude: 17.7, longitude: 75.95 },
    });
    expect(move.body.data.current).toEqual({ villageId: env.village.id, latitude: 17.6599, longitude: 75.9064 });
    expect(move.body.data.villages.map((v: { id: string }) => v.id).sort()).toEqual([env.village.id, env.village2.id].sort());
    // Rejecting with the right profile updatedAt works.
    const rej = await call(admin, 'post', `/profile-change-requests/${move.body.data.id}/reject`, {
      remarks: 'Pin is in the river',
      expectedProfileUpdatedAt: move.body.data.profileUpdatedAt,
    });
    expect(rej.status).toBe(200);
    expect(rej.body.data.status).toBe('REJECTED');
  });

  it('profile files respect the OWN scope of distributors:view', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const ownViewer = await createUser({ 'distributors:list': 'OWN', 'distributors:view': 'OWN', 'distributors:create': 'OWN' });
    const mine = await approvedDistributor(admin, env, ownViewer);
    const theirs = await approvedDistributor(admin, env);
    const doc = async (id: string) => (await call(admin, 'get', `/profile-verifications/${id}`)).body.data.licenseDocKey as string;
    const fileUrl = (s: Session, key: string) => call(s, 'get', `/files/url?fileKey=${encodeURIComponent(key)}`);

    expect((await call(ownViewer, 'get', `/profile-verifications/${theirs.profile.id}`)).status).toBe(403);
    expect((await fileUrl(ownViewer, await doc(theirs.profile.id))).status).toBe(404);
    expect((await fileUrl(ownViewer, await doc(mine.profile.id))).status).toBe(200);

    // Change-request files: the same rule.
    const newDoc = async (d: typeof mine) => {
      const key = await upload(d.session, 'DIST_LICENSE_DOC', 'new.pdf', 'application/pdf', PDF);
      expect((await call(d.session, 'post', '/distributor/profile/change-requests', { changes: { licenseDocKey: key } })).status).toBe(201);
      return key;
    };
    expect((await fileUrl(ownViewer, await newDoc(theirs))).status).toBe(404);
    const ownKey = await newDoc(mine);
    expect((await fileUrl(ownViewer, ownKey)).status).toBe(200);
    // distributors:view ALL opens any; the distributor opens its own; no view → no access.
    const allViewer = await createUser({ 'distributors:view': 'ALL' });
    expect((await fileUrl(allViewer, await doc(theirs.profile.id))).status).toBe(200);
    expect((await fileUrl(allViewer, ownKey)).status).toBe(200);
    expect((await fileUrl(theirs.session, await doc(theirs.profile.id))).status).toBe(200);
    const lister = await createUser({ 'distributors:list': 'ALL' });
    expect((await fileUrl(lister, await doc(mine.profile.id))).status).toBe(404);
  });

  it('GET /distributors leaves out the business-profile details; GET /distributors/:id keeps them', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const d = await approvedDistributor(admin, env);
    const lister = await createUser({ 'distributors:list': 'ALL' });
    const list = await call(lister, 'get', `/distributors?search=${d.profile.code}`);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    const row = list.body.data[0];
    expect(row).toMatchObject({ id: d.profile.id, verificationStatus: 'APPROVED', mobile: d.mobile });
    for (const k of [
      'dateOfBirth',
      'familyMobile',
      'licenseNumber',
      'licenseDocKey',
      'selfPhotoKey',
      'shopPhotoKey',
      'additionalPhotoKeys',
      'addressLine',
      'villageId',
      'pinCode',
      'mapAddress',
      'cropIds',
      'landUnitId',
      'landArea',
      'isSctVedicUser',
      'fieldOfficerAppointed',
      'submittedAt',
    ])
      expect(row).not.toHaveProperty(k);
    const one = await call(admin, 'get', `/distributors/${d.profile.id}`);
    expect(one.body.data).toMatchObject({ licenseNumber: 'MH-FERT-2021-1234', pinCode: '413001', villageId: env.village.id });
  });

  it('PUT /distributors/:id keeps the business-profile rules (family / field-officer mobile, map pin)', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const d = await approvedDistributor(admin, env);
    const fo = mobile();
    expect(
      (
        await call(d.session, 'put', '/distributor/profile', {
          fieldOfficerAppointed: true,
          fieldOfficers: [{ name: 'Ramesh Patil', mobile: fo }],
        })
      ).status,
    ).toBe(200);
    const { familyMobile } = (await call(admin, 'get', `/profile-verifications/${d.profile.id}`)).body.data;
    const edit = (body: object) => call(admin, 'put', `/distributors/${d.profile.id}`, body);

    const family = await edit({ mobile: familyMobile });
    expect(family.status).toBe(422);
    expect(family.body.error.details[0]).toMatchObject({ field: 'body.mobile' });
    const officer = await edit({ mobile: fo });
    expect(officer.status).toBe(422);
    expect(officer.body.error.details[0]).toMatchObject({ field: 'body.mobile' });
    const pin = await edit({ latitude: null, longitude: null });
    expect(pin.status).toBe(422);
    expect(pin.body.error.details[0].message).toContain('Use the business-profile correction');
    // Moving the pin (not clearing it) and other account edits still work.
    const moved = await edit({ latitude: 17.7, longitude: 75.95, email: 'sunil@example.com' });
    expect(moved.status).toBe(200);
    expect(moved.body.data).toMatchObject({ latitude: 17.7, longitude: 75.95, email: 'sunil@example.com' });
    // A draft profile may still clear its pin.
    const draft = await distributor(admin, env);
    expect((await call(draft.session, 'put', '/distributor/profile/draft', { latitude: 17.6, longitude: 75.9 })).status).toBe(200);
    expect((await call(admin, 'put', `/distributors/${draft.profile.id}`, { latitude: null, longitude: null })).status).toBe(200);
  });

  it('the app API is for linked distributors only', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const plain = await createUser({ 'distributors:list': 'ALL' });
    expect((await call(plain, 'get', '/distributor/profile')).status).toBe(403);
    const role = await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } });
    const unlinked = await createUser(null, { roleIds: [role.id] });
    const res = await call(unlinked, 'get', '/distributor/profile');
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('No distributor profile is linked to your account');
    const d = await distributor(admin, env);
    expect((await call(d.session, 'get', '/distributor/profile')).status).toBe(200);
    // The admin queue needs distributors:list; the full profile distributors:view.
    expect((await call(unlinked, 'get', '/profile-verifications')).status).toBe(403);
    expect((await call(plain, 'get', `/profile-verifications/${d.profile.id}`)).status).toBe(403);
  });
});

describe('Profile Verification lists: newest first by default', () => {
  it('the queue lists the latest submission first; change requests the latest request first', async () => {
    const admin = await superAdmin();
    const env = await setup(admin);
    const a = await distributor(admin, env);
    const b = await distributor(admin, env);
    const pending = (id: string, submittedAt: Date) =>
      prisma.distributorProfile.update({ where: { id }, data: { verificationStatus: 'PENDING_VERIFICATION', submittedAt } });
    await pending(a.profile.id, new Date(Date.now() - 60_000));
    await pending(b.profile.id, new Date());
    const ids = async (path: string) => (await call(admin, 'get', path)).body.data.map((x: { id: string }) => x.id);
    expect(await ids(`/profile-verifications?tierId=${env.tier.id}`)).toEqual([b.profile.id, a.profile.id]);
    expect(await ids(`/profile-verifications?tierId=${env.tier.id}&sortOrder=asc`)).toEqual([a.profile.id, b.profile.id]);

    const request = async (d: { session: Session }) => {
      const res = await call(d.session, 'post', '/distributor/profile/change-requests', { changes: { pinCode: '411001' } });
      expect(res.status).toBe(201);
      return res.body.data.id as string;
    };
    const first = await request(await approvedDistributor(admin, env));
    const second = await request(await approvedDistributor(admin, env));
    const listed = (await ids('/profile-change-requests?limit=100')).filter((id: string) => id === first || id === second);
    expect(listed).toEqual([second, first]);
  });
});
