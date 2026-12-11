import { expect } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Grants, type Session } from './api';
import { call, mobile, ok } from './meetings';

/** Fixtures shared by the step 18a field-work tests (each test file builds its own world, once, with ONE tier). */

export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

export async function upload(purpose: string, s?: Session, fileName = 'p.png') {
  const session = s ?? (await superAdmin());
  const pre = await api()
    .post(`${P}/uploads/presign`)
    .set(bearer(session.token))
    .send({ purpose, fileName, mimeType: 'image/png', sizeBytes: PNG.length });
  expect(pre.status, JSON.stringify(pre.body)).toBe(200);
  expect((await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', 'image/png').send(PNG)).status).toBe(200);
  return pre.body.data.fileKey as string;
}

/** A user holding an app role (no permissions), signed in. */
export async function roleUser(code: 'OFFICER' | 'DISTRIBUTOR') {
  const role = await prisma.role.findUniqueOrThrow({ where: { code } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  return { session, userId };
}

/** An admin user with these grants, with its user id. */
export async function adminUser(grants: Grants) {
  const session = await createUser(grants);
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  return { session, userId };
}

/** State → two Districts (Taluka → Village each), one tier (DISTRICT areas), Distributor Task Type / priority / category ids. */
export async function fieldWorld() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `TState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `TDistrict ${s}` });
  const district2 = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `TDistrictB ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `TTaluka ${s}` });
  const village = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `TVillage ${s}` });
  const tier = await ok('/tiers', { code: `TT_${s.toUpperCase()}`, name: `TRole ${s}`, areaLevel: 'DISTRICT' });
  const taskType = await prisma.masterValue.findFirstOrThrow({ where: { type: 'distributor_task_type', isActive: true } });
  const priority = await prisma.masterValue.findFirstOrThrow({ where: { type: 'task_priority', isActive: true } });
  const category = await prisma.masterValue.findFirstOrThrow({ where: { type: 'task_category', isActive: true } });
  const designation = await ok('/designations', { code: `TD_${s.toUpperCase()}`, name: `TPosition ${s}` });
  return { s, state, district, district2, taluka, village, tier, taskType, priority, category, designation };
}
export type FieldWorld = Awaited<ReturnType<typeof fieldWorld>>;

export interface TestDistributor {
  id: string;
  code: string;
  businessName: string;
  userId: string | null;
  session: Session | null;
}
/** A distributor of the world's tier covering `areaIds`; ACTIVE unless `status`; with an app login unless `login: false`. */
export async function distributor(
  w: FieldWorld,
  opts: {
    areaIds?: string[];
    status?: 'ACTIVE' | 'SUSPENDED' | 'PENDING_ACTIVATION';
    login?: boolean;
    creator?: Session;
    officerId?: string;
  } = {},
): Promise<TestDistributor> {
  const businessName = `Agro ${uid()}`;
  const d = await ok(
    '/distributors',
    {
      businessName,
      ownerName: 'Sunil More',
      mobile: mobile(),
      tierId: w.tier.id,
      areaIds: opts.areaIds ?? [w.district.id],
      ...(opts.officerId ? { officerId: opts.officerId } : {}),
    },
    opts.creator,
  );
  const status = opts.status ?? 'ACTIVE';
  if (status !== 'PENDING_ACTIVATION') await prisma.distributorProfile.update({ where: { id: d.id }, data: { accountStatus: status } });
  if (opts.login === false) return { id: d.id, code: d.code as string, businessName, userId: null, session: null };
  const u = await roleUser('DISTRIBUTOR');
  expect((await call('put', `/distributors/${d.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: d.id, code: d.code as string, businessName, userId: u.userId, session: u.session };
}

export interface TestOfficer {
  id: string;
  code: string;
  name: string;
  userId: string | null;
  session: Session | null;
}
/** An ACTIVE officer covering `districtIds` (Super Admin creates officers), with an app login unless `login: false`. */
export async function officer(
  districtIds: string[],
  opts: { name?: string; designationId?: string; login?: boolean } = {},
): Promise<TestOfficer> {
  const firstName = opts.name ?? 'Ravi';
  const lastName = `P${uid()}`;
  const o = await ok('/officers', {
    employeeId: `EMP-${uid()}`,
    photoKey: await upload('OFFICER_PHOTO'),
    dateOfBirth: '1988-02-02',
    address: 'Main Road, Pune 411001',
    firstName,
    lastName,
    mobile: mobile(),
    districtIds,
    ...(opts.designationId ? { designationId: opts.designationId } : {}),
  });
  const name = `${firstName} ${lastName}`;
  if (opts.login === false) return { id: o.id, code: o.code as string, name, userId: null, session: null };
  const u = await roleUser('OFFICER');
  expect((await call('put', `/officers/${o.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: o.id, code: o.code as string, name, userId: u.userId, session: u.session };
}

/** An instant `minutes` from now as ISO (with offset). */
export const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
/** A live-camera photo object for a TASK_REPORT_PHOTO upload. */
export const livePhoto = (fileKey: string, extra: Record<string, unknown> = {}) => ({
  fileKey,
  source: 'CAMERA',
  latitude: 18.5679,
  longitude: 73.9143,
  accuracyM: 10,
  capturedAt: new Date().toISOString(),
  ...extra,
});

export const notes = (userId: string, type: string) =>
  prisma.notification.findMany({ where: { userId, type }, orderBy: { createdAt: 'asc' } });
