import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { OwnFarmer } from '../farmer-app/farmer-app.service';
import { haversineM, villageRefs } from '../field-work/field.shared';
import { notFound } from '../field-work/visits.shared';
import { selfAndAncestors, selfAndDescendants } from '../profiles/profiles.shared';
import { STATE_DISTRICT_MESSAGE, TALUKA_MESSAGE, type ContactLogInput, type SearchDistributorsQuery } from './locator.validator';

/**
 * Distributor Locator (Farmer App Module 14, F9.1–F9.4; step 19). Listed = live, ACTIVE and Verified (APPROVED)
 * Distributors; the farmer's own Distributor is always shown in My Distributor / Details while its profile is live.
 * WhatsApp = the registered mobile; working hours are not captured (null). Contact taps are logged for admins only.
 */
const NOT_FOUND = 'Distributor not found.';
const MAX_CANDIDATES = 500;
const LISTED = { deletedAt: null, accountStatus: 'ACTIVE', verificationStatus: 'APPROVED' } satisfies Prisma.DistributorProfileWhereInput;

const select = {
  id: true,
  code: true,
  ownerName: true,
  businessName: true,
  mobile: true,
  verificationStatus: true,
  latitude: true,
  longitude: true,
  addressLine: true,
  pinCode: true,
  villageId: true,
  village: { select: { name: true } },
} satisfies Prisma.DistributorProfileSelect;
type Row = Prisma.DistributorProfileGetPayload<{ select: typeof select }>;

const phoneOf = (mobile: string) => `+91${mobile}`;
const pinOf = (d: Row) =>
  d.latitude === null || d.longitude === null ? null : { latitude: Number(d.latitude), longitude: Number(d.longitude) };
const brief = (d: Row) => ({
  id: d.id,
  name: d.ownerName,
  firmName: d.businessName,
  phone: phoneOf(d.mobile),
  whatsapp: phoneOf(d.mobile),
  town: d.village?.name ?? null,
  isVerified: d.verificationStatus === 'APPROVED',
});

/** A Distributor the farmer may see: listed, or their own Distributor while live. */
async function visible(me: OwnFarmer, id: string) {
  const own = await prisma.farmerProfile.findUnique({ where: { id: me.id }, select: { distributorId: true } });
  const d = await prisma.distributorProfile.findFirst({
    where: { id, deletedAt: null, ...(own?.distributorId === id ? {} : LISTED) },
    select,
  });
  if (!d) throw notFound(NOT_FOUND);
  return d;
}

async function levelOf(id: string) {
  return prisma.location.findFirst({ where: { id, deletedAt: null }, select: { id: true, level: true } });
}

export const locatorAppService = {
  /** F9.1: the farmer's own Distributor (any status while the profile is live), or null. */
  async my(me: OwnFarmer) {
    const f = await prisma.farmerProfile.findUnique({ where: { id: me.id }, select: { distributorId: true } });
    if (!f?.distributorId) return null;
    const d = await prisma.distributorProfile.findFirst({ where: { id: f.distributorId, deletedAt: null }, select });
    return d ? brief(d) : null;
  },

  /** F9.2: listed Distributors serving the Taluka (or District), or with the shop there; distance sort with lat / lng. */
  async search(_me: OwnFarmer, q: SearchDistributorsQuery) {
    const [state, district] = await Promise.all([levelOf(q.stateId), levelOf(q.districtId)]);
    if (!state || state.level !== 'STATE') throw new ValidationError([{ field: 'query.stateId', message: STATE_DISTRICT_MESSAGE }]);
    if (!district || district.level !== 'DISTRICT' || !(await selfAndAncestors(q.districtId)).includes(q.stateId))
      throw new ValidationError([{ field: 'query.districtId', message: STATE_DISTRICT_MESSAGE }]);
    let target = q.districtId;
    if (q.talukaId) {
      const t = await levelOf(q.talukaId);
      const up = t ? await selfAndAncestors(q.talukaId) : [];
      if (!t || t.level !== 'TALUKA' || !up.includes(q.districtId))
        throw new ValidationError([{ field: 'query.talukaId', message: TALUKA_MESSAGE }]);
      target = q.talukaId;
    }
    const [down, up] = await Promise.all([selfAndDescendants(target), selfAndAncestors(target)]);
    const rows = await prisma.distributorProfile.findMany({
      where: {
        ...LISTED,
        OR: [{ areas: { some: { locationId: { in: [...new Set([...down, ...up])] } } } }, { villageId: { in: down } }],
      },
      select,
      orderBy: [{ ownerName: 'asc' }, { code: 'asc' }],
      take: MAX_CANDIDATES,
    });
    const here = q.lat !== undefined && q.lng !== undefined ? { latitude: q.lat, longitude: q.lng } : null;
    const items = rows.map((d) => {
      const pin = pinOf(d);
      const m = here && pin ? haversineM(here, pin) : null;
      return { d, pin, m };
    });
    if (here) items.sort((a, b) => (a.m === null ? 1 : 0) - (b.m === null ? 1 : 0) || (a.m ?? 0) - (b.m ?? 0));
    const page = items.slice((q.page - 1) * q.limit, q.page * q.limit).map(({ d, pin, m }) => ({
      ...brief(d),
      distanceKm: m === null ? null : Math.round(m / 100) / 10,
      location: pin,
    }));
    return paginated(page, items.length, q.page, q.limit);
  },

  /** F9.3 */
  async get(me: OwnFarmer, id: string) {
    const d = await visible(me, id);
    const [villages, areas] = await Promise.all([
      villageRefs([d.villageId]),
      prisma.distributorArea.findMany({
        where: { distributorId: d.id },
        select: { location: { select: { name: true, level: true, parent: { select: { name: true, level: true } } } } },
      }),
    ]);
    const path = d.villageId ? villages.get(d.villageId)?.path : undefined;
    const place = [d.addressLine, path].filter(Boolean).join(', ');
    const address = [place, d.pinCode].filter(Boolean).join(' ') || null;
    const served = new Set<string>();
    for (const { location: l } of areas) {
      if (l.level === 'TALUKA' || l.level === 'DISTRICT' || l.level === 'DIVISION') served.add(l.name);
      else if (l.level === 'VILLAGE' && l.parent) served.add(l.parent.name);
    }
    const b = brief(d);
    return {
      id: b.id,
      name: b.name,
      firmName: b.firmName,
      phone: b.phone,
      whatsapp: b.whatsapp,
      address,
      talukasServed: [...served].sort((x, y) => x.localeCompare(y)),
      workingHours: null,
      location: pinOf(d),
      isVerified: b.isVerified,
    };
  },

  /** F9.4: fire-and-forget tap log (not shown to the farmer). */
  async contactLog(me: OwnFarmer, id: string, input: ContactLogInput) {
    await visible(me, id);
    await prisma.distributorContactLog.create({ data: { farmerId: me.id, distributorId: id, action: input.action } });
    return { logged: true };
  },
};
