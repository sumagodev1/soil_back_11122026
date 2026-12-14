import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { NotFoundError } from '../../shared/errors/AppError';
import { paginated, paging } from '../../utils/pagination';
import { villagePaths } from '../farmers/farmers.shared';
import { signedDownloadUrl } from '../files/files.service';
import { dayOf, istDateOf, statusWhere, tally, today, varietyName, type ActivityStatus } from '../schedules/schedules.shared';
import { round2 } from './farm-extra.shared';
import type { PlantationCropsQuery, ScheduleActivitiesQuery, ScheduleSummaryQuery } from './farm-extra.validator';
import { activityInclude, activityItem, type OwnFarmer } from './farmer-app.service';

/**
 * Farmer App API group "farm": F5.3 farm details, F5.6 crops for plantation, F6.1 schedule summary and F6.2 the
 * paged activity list. Read-only (no audit). A farm / plantation of another farmer, or a deleted one, is 404.
 */

const named = (v: { id: string; name: string } | null) => (v ? { id: v.id, name: v.name } : null);

/** The caller's live plantation (ACTIVE or HARVESTED), else 404 "Plantation not found". */
async function ownPlantation(me: OwnFarmer, plantationId: string | undefined) {
  if (!plantationId) return;
  const p = await prisma.plantation.findFirst({ where: { id: plantationId, farmerId: me.id, deletedAt: null }, select: { id: true } });
  if (!p) throw new NotFoundError('Plantation');
}

/** The F6.1 / F6.2 base filter: exactly the existing /farmer/schedule filter. */
const scheduleBase = (me: OwnFarmer, plantationId?: string): Prisma.PlantationActivityWhereInput => ({
  farmerId: me.id,
  supersededAt: null,
  plantation: { deletedAt: null },
  ...(plantationId ? { plantationId } : {}),
});

const detailInclude = {
  village: { select: { id: true, name: true } },
  areaUnit: { select: { id: true, name: true } },
  irrigationSource: { select: { id: true, name: true } },
  soilType: { select: { id: true, name: true } },
  plantations: {
    where: { deletedAt: null },
    include: {
      crop: { select: { id: true, name: true } },
      variety: { select: { name: true } },
      season: { select: { id: true, name: true } },
      schedule: { select: { id: true } },
      activities: {
        where: { supersededAt: null },
        select: { status: true, dueDate: true, windowEndDate: true, missedBeforeRegistration: true, completedLate: true },
      },
    },
  },
} satisfies Prisma.FarmInclude;
type DetailPlantation = Prisma.FarmGetPayload<{ include: typeof detailInclude }>['plantations'][number];

function plantationBrief(p: DetailPlantation, todayDay: string) {
  return {
    plantationId: p.id,
    id: p.id,
    cropId: p.crop.id,
    cropName: p.crop.name,
    varietyName: varietyName(p),
    season: named(p.season),
    plantationDate: dayOf(p.plantationDate),
    area: Number(p.area),
    status: p.status,
    harvestedAt: p.harvestedAt ? istDateOf(p.harvestedAt) : null,
    isLateRegistration: p.isLateRegistration,
    scheduleAssigned: !!p.schedule,
    counts: tally(p.activities, todayDay).counts,
  };
}

/** Localised crop name for the farmer's language; for English (or none) the Marathi, else Hindi name. */
function localName(translations: unknown, lang: string | null) {
  const t = (translations ?? {}) as Record<string, unknown>;
  const pick = (k: string) => (typeof t[k] === 'string' && (t[k] as string).trim() ? (t[k] as string) : null);
  if (lang === 'mr' || lang === 'hi') return pick(lang);
  return pick('mr') ?? pick('hi');
}

export const farmExtraService = {
  /** F5.3: one farm of yours with its active and past plantations. */
  async farmDetail(me: OwnFarmer, id: string) {
    const f = await prisma.farm.findFirst({ where: { id, farmerId: me.id, deletedAt: null }, include: detailInclude });
    if (!f) throw new NotFoundError('Farm');
    const todayDay = today();
    const paths = f.villageId ? await villagePaths([f.villageId]) : new Map<string, string>();
    const time = (d: Date | null) => d?.getTime() ?? 0;
    const active = f.plantations
      .filter((p) => p.status === 'ACTIVE')
      .sort((a, b) => time(b.plantationDate) - time(a.plantationDate) || time(b.createdAt) - time(a.createdAt));
    const past = f.plantations
      .filter((p) => p.status === 'HARVESTED')
      .sort((a, b) => time(b.harvestedAt) - time(a.harvestedAt) || time(b.plantationDate) - time(a.plantationDate));
    const totalArea = Number(f.totalArea);
    const used = active.reduce((s, p) => s + Number(p.area), 0);
    const latitude = f.latitude === null ? null : Number(f.latitude);
    const longitude = f.longitude === null ? null : Number(f.longitude);
    return {
      id: f.id,
      farmId: f.id,
      name: f.name,
      farmName: f.name,
      village: f.village ? { id: f.village.id, name: f.village.name, path: paths.get(f.village.id) ?? '' } : null,
      villageText: null,
      totalArea,
      areaUnit: named(f.areaUnit),
      remainingArea: Math.max(0, round2(totalArea - used)),
      irrigationSource: named(f.irrigationSource),
      soilType: named(f.soilType),
      location: latitude === null || longitude === null ? null : { latitude, longitude },
      latitude,
      longitude,
      canDelete: f.plantations.length === 0,
      createdAt: f.createdAt,
      activePlantations: active.map((p) => plantationBrief(p, todayDay)),
      pastPlantations: past.map((p) => plantationBrief(p, todayDay)),
    };
  },

  /** F5.6: active crops (only those with a published schedule unless includeWithoutSchedule). */
  async plantationCrops(me: OwnFarmer, q: PlantationCropsQuery, baseUrl: string) {
    const crops = await prisma.crop.findMany({
      where: { isActive: true, ...(q.includeWithoutSchedule ? {} : { schedules: { some: { status: 'PUBLISHED' } } }) },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        translations: true,
        imageKey: true,
        isPerennial: true,
        schedules: { where: { status: 'PUBLISHED' }, select: { id: true }, take: 1 },
      },
    });
    return crops.map((c) => ({
      cropId: c.id,
      id: c.id,
      name: c.name,
      localName: localName(c.translations, me.language),
      imageUrl: c.imageKey ? signedDownloadUrl(c.imageKey, baseUrl) : null,
      hasSchedule: c.schedules.length > 0,
      isPerennial: c.isPerennial,
    }));
  },

  /** F6.1: counts per status tab (equal to the F6.2 totals for the same filter). */
  async scheduleSummary(me: OwnFarmer, q: ScheduleSummaryQuery) {
    await ownPlantation(me, q.plantationId);
    const todayDay = today();
    const base = scheduleBase(me, q.plantationId);
    const count = (s: ActivityStatus) => prisma.plantationActivity.count({ where: { ...base, OR: statusWhere([s], todayDay) } });
    const [upcoming, dueToday, completed, missed] = await Promise.all([
      count('UPCOMING'),
      count('DUE_TODAY'),
      count('COMPLETED'),
      count('MISSED'),
    ]);
    return { upcoming, dueToday, completed, missed, total: upcoming + dueToday + completed + missed };
  },

  /** F6.2: the paged activity list. History tabs (COMPLETED / MISSED only) newest first, others oldest due first. */
  async scheduleActivities(me: OwnFarmer, q: ScheduleActivitiesQuery) {
    await ownPlantation(me, q.plantationId);
    const todayDay = today();
    const where: Prisma.PlantationActivityWhereInput = {
      ...scheduleBase(me, q.plantationId),
      ...(q.status?.length ? { OR: statusWhere(q.status, todayDay) } : {}),
    };
    const history = !!q.status?.length && q.status.every((s) => s === 'COMPLETED' || s === 'MISSED');
    const dir = history ? ('desc' as const) : ('asc' as const);
    const [total, rows] = await Promise.all([
      prisma.plantationActivity.count({ where }),
      prisma.plantationActivity.findMany({
        where,
        include: activityInclude,
        orderBy: [{ dueDate: dir }, { dayOffset: dir }, { createdAt: dir }, { id: dir }],
        ...paging(q.page, q.limit),
      }),
    ]);
    return paginated(
      rows.map((r) => activityItem(r, me.language, todayDay)),
      total,
      q.page,
      q.limit,
    );
  },
};
