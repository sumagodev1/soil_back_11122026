import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { assertOfficer } from '../farmers/farmers.service';
import {
  ENTITY,
  FarmerAudit,
  fullName,
  lockAssignees,
  newSince,
  notifyNewFarmer,
  recordAssignments,
  splitFarmerName,
} from '../farmers/farmers.shared';
import { isUniqueViolation } from '../field-work/visits.shared';
import { afterCommitPushes } from '../notifications/notifications.engine';
import { isWithin, nextCode } from '../profiles/profiles.shared';
import type { AddFarmerInput } from './distributor-app.farmers.validator';

/**
 * Distributor app, Farmer Management (Distributor App API D4.2–D4.4; PRD Module 6) and the "New" badge shared with
 * D4.1 / D3.1. Own farmers only: a farmer is the caller's while its current Distributor is the caller. Hierarchy and
 * area never widen access; a Distributor never takes over another Distributor's (or an unassigned) farmer.
 */
export const LINKED_TO_OTHER_MESSAGE =
  'This mobile number is already registered with SCT Vedic and linked to another Distributor. You cannot add this farmer.';
const NOT_ASSIGNED_MESSAGE = 'This record is no longer assigned to you.';
const HISTORY_LIMIT = 100;

type Lang = 'en' | 'mr' | 'hi';
/** A master name in the app language (translations { mr, hi }), English fallback. */
export function localName(name: string, translations: unknown, lang: Lang) {
  if (lang === 'en' || !translations || typeof translations !== 'object') return name;
  const t = (translations as Record<string, unknown>)[lang];
  return typeof t === 'string' && t.trim() ? t : name;
}

// ── "New" badge ──────────────────────────────────────────────────────────────
/**
 * When the farmer was linked to `me`: the latest DISTRIBUTOR assignment to me, else the farmer's creation. A farmer
 * is New for me while it was linked within Settings → farmer.newBadgeDays (as the Admin Panel's New flag) and I have
 * not opened it (D4.2) since.
 */
const linkedAtSql = (me: string) =>
  Prisma.sql`COALESCE((SELECT max(a.created_at) FROM sct_farmer_assignments a
     WHERE a.farmer_id = f.id AND a.kind = 'DISTRIBUTOR' AND a.to_id = ${me}::uuid), f.created_at)`;

/** Ids of my live farmers that are New (optionally only among `onlyIds`). */
export async function newFarmerIds(me: string, onlyIds?: string[]): Promise<string[]> {
  const since = await newSince();
  if (!since || (onlyIds && !onlyIds.length)) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT f.id::text AS id
      FROM sct_farmer_profiles f CROSS JOIN LATERAL (SELECT ${linkedAtSql(me)} AS linked_at) l
     WHERE f.distributor_id = ${me}::uuid AND f.deleted_at IS NULL
       ${onlyIds ? Prisma.sql`AND f.id = ANY(${onlyIds}::uuid[])` : Prisma.empty}
       AND l.linked_at >= ${since}
       AND (f.distributor_seen_at IS NULL OR f.distributor_seen_at < l.linked_at)`;
  return rows.map((r) => r.id);
}

/**
 * Marks the farmer seen by its current Distributor (clears New). Raw SQL on purpose: updated_at is not touched, so
 * an admin editing the farmer at the same time gets no false "changed by someone else" conflict. Never earlier
 * than the latest assignment, so clock differences cannot leave the badge on.
 */
async function markSeen(db: Prisma.TransactionClient, farmerId: string, me: string) {
  await db.$executeRaw`
    UPDATE sct_farmer_profiles f
       SET distributor_seen_at = GREATEST(clock_timestamp(), ${linkedAtSql(me)})
     WHERE f.id = ${farmerId}::uuid AND f.distributor_id = ${me}::uuid`;
}

// ── Helpers ──────────────────────────────────────────────────────────────────
/** Village, Block (Taluka) and District names of a village. */
async function placeOf(villageId: string) {
  const rows = await prisma.$queryRaw<{ name: string; level: string }[]>`
    WITH RECURSIVE up AS (
      SELECT id, parent_id, name, level, 0 AS depth FROM sct_locations WHERE id = ${villageId}::uuid
      UNION ALL
      SELECT l.id, l.parent_id, l.name, l.level, up.depth + 1 FROM sct_locations l JOIN up ON l.id = up.parent_id WHERE up.depth < 10
    )
    SELECT name, level::text AS level FROM up ORDER BY depth`;
  const at = (level: string) => rows.find((r) => r.level === level)?.name ?? null;
  return { village: rows[0]?.name ?? null, block: at('TALUKA'), district: at('DISTRICT') };
}

type LandRow = {
  id: string;
  farmName: string | null;
  landArea: Prisma.Decimal | null;
  landUnitId: string | null;
  cropIds: string[];
  farmLatitude: Prisma.Decimal | null;
  farmLongitude: Prisma.Decimal | null;
};
export type FarmDetails = {
  farmName: string | null;
  landArea: number | null;
  landUnit: string | null;
  crops: string[];
  farmLocation: { latitude: number; longitude: number } | null;
};
/**
 * Farm name, land area + unit, crops and farm pin per farmer. The values entered in the Distributor app (D4.4) win;
 * otherwise a Farmer App farmer's farms (area summed when every farm uses one unit) and active plantations' crops.
 */
export async function farmDetails(rows: LandRow[], lang: Lang): Promise<Map<string, FarmDetails>> {
  const ids = rows.map((r) => r.id);
  const unitIds = [...new Set(rows.map((r) => r.landUnitId).filter((x): x is string => !!x))];
  const cropIds = [...new Set(rows.flatMap((r) => r.cropIds))];
  const [farms, plantations, units, crops] = await Promise.all([
    ids.length
      ? prisma.farm.findMany({
          where: { farmerId: { in: ids }, deletedAt: null },
          select: {
            farmerId: true,
            name: true,
            latitude: true,
            longitude: true,
            totalArea: true,
            areaUnitId: true,
            areaUnit: { select: { name: true, translations: true } },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      : [],
    ids.length
      ? prisma.plantation.findMany({
          where: { farmerId: { in: ids }, deletedAt: null, status: 'ACTIVE' },
          select: { farmerId: true, crop: { select: { id: true, name: true, translations: true } } },
          orderBy: [{ plantationDate: 'asc' }, { id: 'asc' }],
        })
      : [],
    unitIds.length
      ? prisma.masterValue.findMany({ where: { id: { in: unitIds } }, select: { id: true, name: true, translations: true } })
      : [],
    cropIds.length ? prisma.crop.findMany({ where: { id: { in: cropIds } }, select: { id: true, name: true, translations: true } }) : [],
  ]);
  const out = new Map<string, FarmDetails>();
  for (const r of rows) {
    const own = farms.filter((x) => x.farmerId === r.id);
    const sameUnit = own.length > 0 && own.every((x) => x.areaUnitId === own[0]!.areaUnitId);
    const unit = r.landArea !== null ? units.find((u) => u.id === r.landUnitId) : sameUnit ? own[0]!.areaUnit : null;
    const cropList = r.cropIds.length
      ? r.cropIds.map((id) => crops.find((c) => c.id === id)).filter((c): c is (typeof crops)[number] => !!c)
      : [...new Map(plantations.filter((p) => p.farmerId === r.id).map((p) => [p.crop.id, p.crop])).values()];
    const pin =
      r.farmLatitude !== null && r.farmLongitude !== null
        ? { latitude: r.farmLatitude, longitude: r.farmLongitude }
        : own.find((x) => x.latitude !== null && x.longitude !== null);
    out.set(r.id, {
      farmName: r.farmName ?? own[0]?.name ?? null,
      landArea:
        r.landArea !== null
          ? Number(r.landArea)
          : sameUnit
            ? Math.round(own.reduce((sum, x) => sum + Number(x.totalArea) * 100, 0)) / 100
            : null,
      landUnit: unit ? localName(unit.name, unit.translations, lang) : null,
      crops: cropList.map((c) => localName(c.name, c.translations, lang)),
      farmLocation: pin ? { latitude: Number(pin.latitude), longitude: Number(pin.longitude) } : null,
    });
  }
  return out;
}

/** 404 for a farmer I never had; 403 NOT_ASSIGNED when it was mine (assignment history, own sales or visits) and moved. */
async function assertMine(me: string, farmerId: string) {
  const f = await prisma.farmerProfile.findUnique({ where: { id: farmerId } });
  if (f && !f.deletedAt && f.distributorId === me) return f;
  if (f) {
    const [hist, sale, visit] = await Promise.all([
      prisma.farmerAssignment.count({ where: { farmerId, kind: 'DISTRIBUTOR', OR: [{ toId: me }, { fromId: me }] } }),
      prisma.farmerSale.count({ where: { farmerId, distributorId: me } }),
      prisma.distributorFarmVisit.count({ where: { farmerId, distributorId: me } }),
    ]);
    if (hist + sale + visit > 0) throw new AppError(403, 'NOT_ASSIGNED', NOT_ASSIGNED_MESSAGE);
  }
  throw new NotFoundError('Farmer');
}

/** My distributor row with what D4.4 needs. */
async function loadMe(db: Prisma.TransactionClient, me: string) {
  return db.distributorProfile.findUniqueOrThrow({
    where: { id: me },
    select: {
      id: true,
      mobile: true,
      officerId: true,
      accountStatus: true,
      tier: { select: { canAddFarmers: true } },
      areas: { select: { locationId: true } },
    },
  });
}

/** D4.3 result for a mobile (no details of another Distributor's farmer, ever). */
async function mobileResult(me: string, mobile: string, db: Prisma.TransactionClient = prisma) {
  const [farmer, officer] = await Promise.all([
    db.farmerProfile.findFirst({ where: { mobile, deletedAt: null }, select: { id: true, distributorId: true } }),
    db.officerProfile.findFirst({ where: { mobile, deletedAt: null }, select: { id: true } }),
  ]);
  if (farmer && farmer.distributorId === me) return { result: 'LINKED_TO_YOU' as const, farmerId: farmer.id };
  // Another Distributor's farmer, an unassigned farmer (only the farmer may choose a Distributor) or an SCT staff number.
  if (farmer || officer) return { result: 'LINKED_TO_OTHER' as const, message: LINKED_TO_OTHER_MESSAGE };
  return { result: 'NOT_FOUND' as const };
}

const linkedToOther = () => new AppError(409, 'LINKED_TO_OTHER', LINKED_TO_OTHER_MESSAGE);

export const distributorFarmersService = {
  /** D4.2: farmer details with my purchase and visit history; clears the New badge. */
  async get(me: string, farmerId: string, lang: Lang) {
    const f = await assertMine(me, farmerId);
    const [place, land, sales, visits, requests] = await Promise.all([
      placeOf(f.villageId),
      farmDetails([f], lang),
      prisma.farmerSale.findMany({
        where: { farmerId, distributorId: me },
        select: {
          id: true,
          confirmedAt: true,
          totalAmount: true,
          invoices: { select: { id: true, billNo: true, state: true, issuedAt: true }, orderBy: { issuedAt: 'desc' } },
        },
        orderBy: [{ confirmedAt: 'desc' }, { id: 'desc' }],
        take: HISTORY_LIMIT,
      }),
      prisma.distributorFarmVisit.findMany({
        where: { farmerId, distributorId: me },
        select: { id: true, visitedAt: true, purpose: { select: { name: true, translations: true } } },
        orderBy: [{ visitedAt: 'desc' }, { id: 'desc' }],
        take: HISTORY_LIMIT,
      }),
      prisma.farmVisitRequest.findMany({
        where: { farmerId, distributorId: me },
        select: { id: true, visitDate: true, status: true },
        orderBy: [{ visitDate: 'desc' }, { id: 'desc' }],
        take: HISTORY_LIMIT,
      }),
    ]);
    const farm = land.get(f.id)!;

    const visitHistory = [
      ...visits.map((v) => ({
        sort: v.visitedAt.getTime(),
        item: {
          kind: 'FARM_VISIT' as const,
          visitId: v.id,
          visitedAt: v.visitedAt,
          purpose: localName(v.purpose.name, v.purpose.translations, lang),
        },
      })),
      ...requests.map((r) => {
        const day = r.visitDate.toISOString().slice(0, 10);
        return {
          sort: new Date(`${day}T00:00:00+05:30`).getTime(),
          item: { kind: 'FARMER_REQUEST' as const, requestId: r.id, scheduledDate: day, status: r.status },
        };
      }),
    ]
      .sort((a, b) => b.sort - a.sort)
      .slice(0, HISTORY_LIMIT)
      .map((x) => x.item);

    await markSeen(prisma, farmerId, me);
    return {
      farmerId: f.id,
      farmerCode: f.code,
      name: fullName(f),
      mobile: f.mobile,
      source: f.source,
      village: place.village,
      block: place.block,
      district: place.district,
      farmName: farm.farmName,
      landArea: farm.landArea,
      landUnit: farm.landUnit,
      crops: farm.crops,
      farmLocation: farm.farmLocation,
      purchaseHistory: sales.map((s) => {
        const inv = s.invoices.find((i) => i.state === 'ACTIVE') ?? s.invoices[0] ?? null;
        return {
          saleId: s.id,
          invoiceId: inv?.id ?? null,
          billNo: inv?.billNo ?? null,
          saleDateTime: s.confirmedAt,
          totalAmount: Number(s.totalAmount),
        };
      }),
      visitHistory,
    };
  },

  /** D4.3: NOT_FOUND (go on adding) / LINKED_TO_YOU (+ farmerId) / LINKED_TO_OTHER (message only). */
  checkMobile: (me: string, mobile: string) => mobileResult(me, mobile),

  /**
   * D4.4 🔒: a manual farmer linked to me (my tier must allow farmers: 403 otherwise). Duplicate check by mobile:
   * mine → 200 { alreadyLinked }; anyone else's → 409 LINKED_TO_OTHER. The village must be inside my areas. The
   * Officer mapped to me becomes the farmer's Officer when active and covering the village (else none: the farmer
   * shows in the Admin Panel's Unassigned queue); that Officer gets NEW_FARMER_OFFICER.
   */
  async create(access: AccessContext, me: string, input: AddFarmerInput, client: ClientInfo) {
    const d = await loadMe(prisma, me);
    if (!d.tier.canAddFarmers) throw new ForbiddenError('Your role cannot add farmers.');
    const before = await mobileResult(me, input.mobile);
    if (before.result === 'LINKED_TO_YOU') return { created: false as const, data: { farmerId: before.farmerId, alreadyLinked: true } };
    if (before.result === 'LINKED_TO_OTHER') throw linkedToOther();
    if (input.mobile === d.mobile) throw new ValidationError([{ field: 'body.mobile', message: 'You cannot add yourself as a farmer.' }]);
    await assertDetails(d, input);
    const officerId = await mappedOfficer(d.officerId, input.villageId);

    try {
      const f = await afterCommitPushes(() =>
        prisma.$transaction(async (tx) => {
          // Lock order as everywhere for farmers: Officer, Distributor, then the farmer. Re-checked under the locks.
          await lockAssignees(tx, { officerId, distributorId: me });
          const locked = await loadMe(tx, me);
          if (locked.accountStatus !== 'ACTIVE') throw new ForbiddenError('Your distributor account is not active.');
          if (!locked.tier.canAddFarmers) throw new ForbiddenError('Your role cannot add farmers.');
          if (
            !(await isWithin(
              input.villageId,
              locked.areas.map((a) => a.locationId),
              tx,
            ))
          )
            throw outsideArea();
          const officer = await mappedOfficer(officerId, input.villageId, tx);
          const again = await mobileResult(me, input.mobile, tx);
          if (again.result !== 'NOT_FOUND') return again;

          const { firstName, lastName } = splitFarmerName(input.farmerName);
          const created = await tx.farmerProfile.create({
            data: {
              code: await nextCode('farmer', tx),
              firstName,
              lastName,
              mobile: input.mobile,
              villageId: input.villageId,
              officerId: officer,
              distributorId: me,
              farmLatitude: input.farmLocation.latitude,
              farmLongitude: input.farmLocation.longitude,
              farmAddress: input.farmLocation.address ?? null,
              address: input.address ?? null,
              farmName: input.farmName ?? null,
              landArea: input.landArea ?? null,
              landUnitId: input.landArea != null ? (input.landUnitId ?? null) : null,
              cropIds: input.cropIds ?? [],
              addedByDistributorId: me,
              source: 'MANUAL',
              createdById: access.userId,
              updatedById: access.userId,
            },
          });
          await recordAssignments(
            tx,
            [
              { kind: 'DISTRIBUTOR' as const, fromId: null, toId: me, farmerId: created.id },
              ...(officer ? [{ kind: 'OFFICER' as const, fromId: null, toId: officer, farmerId: created.id }] : []),
            ],
            { source: 'CREATE', reason: 'Added in the Distributor app', changedById: access.userId },
          );
          // Added by me: not New for me.
          await markSeen(tx, created.id, me);
          await auditService.log(
            {
              actorId: access.userId,
              action: FarmerAudit.CREATED,
              entityType: ENTITY,
              entityId: created.id,
              newValues: {
                code: created.code,
                mobile: created.mobile,
                villageId: created.villageId,
                officerId: officer,
                distributorId: me,
                source: 'MANUAL',
                channel: 'DISTRIBUTOR_APP',
              },
              client,
            },
            tx,
          );
          await notifyNewFarmer(tx, created, { officerId: officer });
          return { result: 'CREATED' as const, farmerId: created.id, farmerCode: created.code };
        }),
      );
      if (f.result === 'CREATED')
        return { created: true as const, data: { farmerId: f.farmerId, farmerCode: f.farmerCode, source: 'MANUAL' } };
      if (f.result === 'LINKED_TO_YOU') return { created: false as const, data: { farmerId: f.farmerId, alreadyLinked: true } };
      throw linkedToOther();
    } catch (e) {
      // Same mobile added at the same moment (live-mobile unique index): answer like the duplicate check.
      if (!isUniqueViolation(e)) throw e;
      const after = await mobileResult(me, input.mobile);
      if (after.result === 'LINKED_TO_YOU') return { created: false as const, data: { farmerId: after.farmerId, alreadyLinked: true } };
      if (after.result === 'LINKED_TO_OTHER') throw linkedToOther();
      throw new ConflictError('Please try again.');
    }
  },
};

const outsideArea = () => new ValidationError([{ field: 'body.villageId', message: 'This village is outside your assigned area.' }]);

/** Village (live, active, inside my areas), land unit (active land_unit) and crops (active). 422 per field. */
async function assertDetails(d: Awaited<ReturnType<typeof loadMe>>, input: AddFarmerInput) {
  const issues: ErrorDetail[] = [];
  const add = (field: string, message: string) => issues.push({ field: `body.${field}`, message });
  const [village, unit, crops] = await Promise.all([
    prisma.location.findUnique({ where: { id: input.villageId }, select: { level: true, isActive: true, deletedAt: true } }),
    input.landArea != null && input.landUnitId
      ? prisma.masterValue.findUnique({ where: { id: input.landUnitId }, select: { type: true, isActive: true } })
      : null,
    input.cropIds?.length ? prisma.crop.findMany({ where: { id: { in: input.cropIds }, isActive: true }, select: { id: true } }) : [],
  ]);
  if (!village || village.deletedAt || village.level !== 'VILLAGE') add('villageId', 'Choose a village from the list');
  else if (!village.isActive) add('villageId', 'This village is inactive');
  else if (
    !(await isWithin(
      input.villageId,
      d.areas.map((a) => a.locationId),
    ))
  )
    add('villageId', 'This village is outside your assigned area.');
  if (input.landArea != null && input.landUnitId && (!unit || unit.type !== 'land_unit' || !unit.isActive))
    add('landUnitId', 'Select a land area unit.');
  for (const [i, id] of (input.cropIds ?? []).entries())
    if (!crops.some((c) => c.id === id)) add(`cropIds.${i}`, 'This crop is not available. Choose crops from the list.');
  if (issues.length) throw new ValidationError(issues);
}

/** The Officer mapped to me, when active and covering the village; else none. */
async function mappedOfficer(officerId: string | null, villageId: string, db: Prisma.TransactionClient = prisma) {
  if (!officerId) return null;
  try {
    await assertOfficer(officerId, villageId, db);
    return officerId;
  } catch (e) {
    if (e instanceof AppError) return null;
    throw e;
  }
}
