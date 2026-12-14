import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { nextCode } from '../../src/modules/profiles/profiles.shared';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';

/** GET /profiles/user-links: which Officer / Distributor / Farmer profile each RBAC user is linked to (Users page). */

const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

async function ok<T = { id: string }>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await api()
    .post(`${P}${path}`)
    .set(bearer((await superAdmin()).token))
    .send(body);
  if (res.status !== 201) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}

async function userWithRole(code: 'FARMER' | 'DISTRIBUTOR' | 'OFFICER') {
  const u = await createUser(null);
  const role = await prisma.role.findUniqueOrThrow({ where: { code } });
  await prisma.userRole.create({ data: { userId: u.user.id, roleId: role.id } });
  return u.user.id;
}

async function links(userIds: string, token?: string) {
  return api()
    .get(`${P}/profiles/user-links`)
    .query({ userIds })
    .set(bearer(token ?? (await superAdmin()).token));
}

let villageId: string;
let tierId: string;

beforeAll(async () => {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `State ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `District ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `Taluka ${s}` });
  villageId = (await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `Village ${s}` })).id;
  tierId = (await ok('/tiers', { code: `LINKS_${s.toUpperCase()}`, name: `Links ${s}`, areaLevel: 'VILLAGE', canAddFarmers: true })).id;
});

const officer = async (userId: string, deletedAt: Date | null = null) =>
  prisma.officerProfile.create({
    data: { code: await nextCode('officer', prisma), userId, firstName: 'Ravi', lastName: 'Patil', mobile: mobile(), deletedAt },
  });

describe('Profile user links', () => {
  it('returns the linked officer, distributor and farmer with code and name; unlinked users return nothing', async () => {
    const [officerUser, distributorUser, farmerUser, plainUser] = await Promise.all([
      userWithRole('OFFICER'),
      userWithRole('DISTRIBUTOR'),
      userWithRole('FARMER'),
      userWithRole('FARMER'),
    ]);
    const o = await officer(officerUser);
    const d = await prisma.distributorProfile.create({
      data: {
        code: await nextCode('distributor', prisma),
        userId: distributorUser,
        businessName: `Agro ${uid()}`,
        ownerName: 'Owner',
        mobile: mobile(),
        tierId,
      },
    });
    const f = await prisma.farmerProfile.create({
      data: { code: await nextCode('farmer', prisma), userId: farmerUser, firstName: 'Ganesh', mobile: mobile(), villageId },
    });

    const res = await links([officerUser, distributorUser, farmerUser, plainUser, officerUser].join(','));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(3);
    expect(res.body.data).toEqual(
      expect.arrayContaining([
        { userId: officerUser, kind: 'officer', id: o.id, code: o.code, name: 'Ravi Patil' },
        { userId: distributorUser, kind: 'distributor', id: d.id, code: d.code, name: d.businessName },
        { userId: farmerUser, kind: 'farmer', id: f.id, code: f.code, name: 'Ganesh' },
      ]),
    );
    expect(o.code).toMatch(/^OFF-\d{6}$/);

    const none = await links(plainUser);
    expect(none.status).toBe(200);
    expect(none.body.data).toEqual([]);
  });

  it('leaves out deleted profiles', async () => {
    const userId = await userWithRole('OFFICER');
    await officer(userId, new Date());
    const res = await links(userId);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  it('needs users:list', async () => {
    const id = randomUUID();
    expect((await api().get(`${P}/profiles/user-links`).query({ userIds: id })).status).toBe(401);
    const plain = await createUser(null);
    expect((await links(id, plain.token)).status).toBe(403);
    const lister = await createUser({ 'users:list': 'ALL' });
    expect((await links(id, lister.token)).status).toBe(200);
  });

  it('rejects missing, empty, malformed and too many ids with 422', async () => {
    const token = (await superAdmin()).token;
    expect((await api().get(`${P}/profiles/user-links`).set(bearer(token))).status).toBe(422);
    expect((await links('', token)).status).toBe(422);
    expect((await links(' , ', token)).status).toBe(422);
    expect((await links(`${randomUUID()},not-a-uuid`, token)).status).toBe(422);
    const many = Array.from({ length: 101 }, () => randomUUID()).join(',');
    expect((await links(many, token)).status).toBe(422);
    const hundred = Array.from({ length: 100 }, () => randomUUID()).join(',');
    expect((await links(hundred, token)).status).toBe(200);
  });
});
