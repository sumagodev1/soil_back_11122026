import type { PlantationActivityStatus, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { registerFileAccess } from '../files/files.service';
import { fullName, people, personOf, villagePaths, type Person } from '../farmers/farmers.shared';
import { notify } from '../notifications/notifications.engine';
import { todayIst } from '../profiles/profiles.shared';

/**
 * Pieces shared by the schedule engine (step 14): IST calendar dates, the derived activity status, the
 * compliance formula, the response shapes of activities / alerts / plantations / farms, notifications and the
 * file access rules for plantation photos and activity proof photos.
 */
export const PLANTATION_ENTITY = 'plantation';
export const ACTIVITY_ENTITY = 'plantation_activity';
export const ALERT_ENTITY = 'schedule_alert';
/** StoredFile refTypes: PLANTATION_PHOTO → plantation (refId plantation id); ACTIVITY_PROOF_PHOTO → plantation_activity. */
export const PLANTATION_FILE_REF = PLANTATION_ENTITY;
export const ACTIVITY_FILE_REF = ACTIVITY_ENTITY;

export const ScheduleAudit = {
  PLANTATION_REGISTERED: 'PLANTATION_REGISTERED',
  PLANTATION_HARVESTED: 'PLANTATION_HARVESTED',
  PLANTATION_DELETED: 'PLANTATION_DELETED',
  PLANTATION_CORRECTED: 'PLANTATION_CORRECTED',
  PLANTATION_SCHEDULE_APPLIED: 'PLANTATION_SCHEDULE_APPLIED',
  FARM_CREATED: 'FARM_CREATED',
  FARM_UPDATED: 'FARM_UPDATED',
  FARM_DELETED: 'FARM_DELETED',
  ACTIVITY_COMPLETED: 'ACTIVITY_COMPLETED',
  ACTIVITY_REMARK_ADDED: 'ACTIVITY_REMARK_ADDED',
  SCHEDULE_ALERT_CLOSED: 'SCHEDULE_ALERT_CLOSED',
  SCHEDULE_ACTIVITIES_EXPORTED: 'SCHEDULE_ACTIVITIES_EXPORTED',
} as const;

export const ACTIVITY_STATUSES = ['UPCOMING', 'DUE_TODAY', 'COMPLETED', 'MISSED'] as const;
export type ActivityStatus = (typeof ACTIVITY_STATUSES)[number];
export const ALERT_TYPES = ['MISSED_ACTIVITY', 'LATE_REGISTRATION', 'NO_SCHEDULE'] as const;
export const ALERT_STATUSES = ['OPEN', 'FOLLOWED_UP', 'CLOSED'] as const;

/** Plantation dates may be at most this many days ahead; past dates up to the schedule duration (or this). */
export const MAX_FUTURE_DAYS = 30;
export const MAX_PAST_DAYS_WITHOUT_SCHEDULE = 1095;
/**
 * Perennial crops (Crop Master "perennial") may be registered with older plantation dates: up to the schedule
 * duration or this many days, whichever is more (Farmer App FRM:430 "perennial crops older per Crop Master").
 */
export const PERENNIAL_MAX_PAST_DAYS = 1095;
/**
 * Offline completions (Farmer App FRM:601): a submittedAtDevice inside the completion window counts as on time
 * when the request reaches the server at most this many days after the window end. Default to confirm with SCT.
 */
export const OFFLINE_SYNC_DAYS = 7;
/** How far a device clock may be ahead of the server for submittedAtDevice (minutes). */
export const DEVICE_CLOCK_SKEW_MINUTES = 5;
export const MAX_PHOTOS = 3;

// ── IST calendar dates (YYYY-MM-DD) ─────────────────────────────────────────
/** A @db.Date column value (UTC midnight) as YYYY-MM-DD. */
export const dayOf = (d: Date) => d.toISOString().slice(0, 10);
/** YYYY-MM-DD as a @db.Date value. */
export const dateOf = (day: string) => new Date(`${day}T00:00:00Z`);
export function addDays(day: string, n: number) {
  const d = dateOf(day);
  d.setUTCDate(d.getUTCDate() + n);
  return dayOf(d);
}
export const today = (now = new Date()) => todayIst(now);
/** The IST calendar date of an instant (e.g. registeredAt). */
export const istDateOf = (at: Date) => todayIst(at);

/** A YYYY-MM-DD date as DD/MM/YYYY, for texts people read (messages, notifications); API fields stay ISO. */
export const displayDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/**
 * API status: PENDING is UPCOMING before the due date, DUE_TODAY from it through the window end, and MISSED once
 * the window has ended (what the Missed job stores on its next run; also for harvested plantations, which the
 * job skips). COMPLETED and MISSED rows keep their stored status.
 */
export function apiStatus(row: { status: PlantationActivityStatus; dueDate: Date; windowEndDate: Date }, todayDay: string): ActivityStatus {
  if (row.status !== 'PENDING') return row.status;
  if (dayOf(row.dueDate) > todayDay) return 'UPCOMING';
  return dayOf(row.windowEndDate) < todayDay ? 'MISSED' : 'DUE_TODAY';
}

/** Prisma filter for API statuses (today = IST date), matching apiStatus. */
export function statusWhere(statuses: readonly ActivityStatus[], todayDay: string): Prisma.PlantationActivityWhereInput[] {
  const today = dateOf(todayDay);
  return statuses.map((s) =>
    s === 'UPCOMING'
      ? { status: 'PENDING', dueDate: { gt: today } }
      : s === 'DUE_TODAY'
        ? { status: 'PENDING', dueDate: { lte: today }, windowEndDate: { gte: today } }
        : s === 'MISSED'
          ? { OR: [{ status: 'MISSED' }, { status: 'PENDING', windowEndDate: { lt: today } }] }
          : { status: s },
  );
}

export interface Counts {
  upcoming: number;
  dueToday: number;
  completed: number;
  missed: number;
}
type CountRow = {
  status: PlantationActivityStatus;
  dueDate: Date;
  windowEndDate: Date;
  missedBeforeRegistration: boolean;
  completedLate: boolean;
};

/**
 * Counts and compliance over non-superseded rows: compliance % = round(100 × completed on time ÷ (completed on
 * time + completed late + missed not before registration)); null when nothing counts yet. An activity missed
 * before registration stays out of the compliance figure, also when it is submitted late afterwards.
 */
export function tally(rows: CountRow[], todayDay: string): { counts: Counts; compliancePercent: number | null } {
  const counts: Counts = { upcoming: 0, dueToday: 0, completed: 0, missed: 0 };
  let onTime = 0;
  let late = 0;
  let missedAfter = 0;
  for (const r of rows) {
    const s = apiStatus(r, todayDay);
    if (s === 'UPCOMING') counts.upcoming++;
    else if (s === 'DUE_TODAY') counts.dueToday++;
    else if (s === 'COMPLETED') {
      counts.completed++;
      if (!r.completedLate) onTime++;
      else if (!r.missedBeforeRegistration) late++;
    } else {
      counts.missed++;
      if (!r.missedBeforeRegistration) missedAfter++;
    }
  }
  return { counts, compliancePercent: compliance(onTime, late, missedAfter) };
}
export function compliance(onTime: number, late: number, missedAfterRegistration: number) {
  const d = onTime + late + missedAfterRegistration;
  return d ? Math.round((100 * onTime) / d) : null;
}

// ── Text ─────────────────────────────────────────────────────────────────────
export type Lang3 = { en: string; mr?: string; hi?: string };
export const en = (v: unknown) => (v as Lang3 | null)?.en ?? '';
/** The text in a language, falling back to English. */
export const inLang = (v: unknown, lang: string | null | undefined) => {
  const t = (v ?? {}) as Record<string, string | undefined>;
  return (lang && t[lang]) || t.en || '';
};
export interface FormFieldDef {
  key: string;
  label: Lang3;
  type: 'TEXT' | 'NUMBER' | 'DROPDOWN';
  required: boolean;
  options?: { value: string; label: string }[];
}
export const formFieldsOf = (v: unknown) => (Array.isArray(v) ? (v as FormFieldDef[]) : []);

// ── Response shapes ─────────────────────────────────────────────────────────
const plantationRefSelect = {
  id: true,
  plantationDate: true,
  status: true,
  varietyText: true,
  crop: { select: { id: true, name: true } },
  variety: { select: { name: true } },
  farm: { select: { id: true, name: true } },
} satisfies Prisma.PlantationSelect;

const farmerRefSelect = {
  id: true,
  code: true,
  firstName: true,
  lastName: true,
  mobile: true,
  villageId: true,
  createdById: true,
  officer: { select: { id: true, code: true, firstName: true, lastName: true } },
  distributor: { select: { id: true, code: true, businessName: true } },
} satisfies Prisma.FarmerProfileSelect;

type PlantationRefRow = Prisma.PlantationGetPayload<{ select: typeof plantationRefSelect }>;
type FarmerRefRow = Prisma.FarmerProfileGetPayload<{ select: typeof farmerRefSelect }>;

export const varietyName = (p: { varietyText: string | null; variety: { name: string } | null }) =>
  p.variety?.name ?? p.varietyText ?? null;

export const plantationRef = (p: PlantationRefRow) => ({
  id: p.id,
  crop: p.crop,
  variety: varietyName(p),
  farm: p.farm,
  plantationDate: dayOf(p.plantationDate),
  status: p.status,
});
export const farmerRef = (f: FarmerRefRow, paths: Map<string, string>) => ({
  id: f.id,
  code: f.code,
  name: fullName(f),
  mobile: f.mobile,
  villagePath: paths.get(f.villageId) ?? '',
});
export const officerRef = (f: FarmerRefRow) => (f.officer ? { id: f.officer.id, code: f.officer.code, name: fullName(f.officer) } : null);

/** The crop whose schedule produced a row (differs from the plantation's crop for rows superseded by a crop correction). */
const sourceCropSelect = { schedule: { select: { crop: { select: { id: true, name: true } } } } } as const;

export const itemInclude = {
  scheduleActivity: { select: { title: true, instructions: true, formFields: true, photoRequired: true, ...sourceCropSelect } },
  plantation: { select: plantationRefSelect },
  farmer: { select: farmerRefSelect },
  _count: { select: { remarks: true } },
} satisfies Prisma.PlantationActivityInclude;
export type ItemRow = Prisma.PlantationActivityGetPayload<{ include: typeof itemInclude }>;

/** ScheduleActivityItem rows (monitoring list, farmer Schedules tab). */
export async function toItems(rows: ItemRow[], todayDay = today()) {
  const paths = await villagePaths(rows.map((r) => r.farmer.villageId));
  return rows.map((r) => toItem(r, paths, todayDay));
}
export function toItem(r: ItemRow, paths: Map<string, string>, todayDay: string) {
  return {
    id: r.id,
    title: en(r.scheduleActivity.title),
    dayOffset: r.dayOffset,
    dueDate: dayOf(r.dueDate),
    windowEndDate: dayOf(r.windowEndDate),
    status: apiStatus(r, todayDay),
    missedBeforeRegistration: r.missedBeforeRegistration,
    missedOn: r.missedOn ? dayOf(r.missedOn) : null,
    completedAt: r.completedAt,
    completedLate: r.completedLate,
    photoRequired: r.scheduleActivity.photoRequired,
    remarkCount: r._count.remarks,
    superseded: !!r.supersededAt,
    farmer: farmerRef(r.farmer, paths),
    officer: officerRef(r.farmer),
    distributor: r.farmer.distributor,
    plantation: plantationOf(r.plantation, r.scheduleActivity.schedule.crop),
  };
}

/**
 * The plantation reference of a row. A row superseded by a crop correction reports the crop it belonged to
 * (its schedule's crop), without the current crop's variety.
 */
function plantationOf(p: PlantationRefRow, sourceCrop: { id: string; name: string }) {
  const ref = plantationRef(p);
  return sourceCrop.id === p.crop.id ? ref : { ...ref, crop: sourceCrop, variety: null };
}

export const remarkDto = (
  r: { id: string; body: string; authorId: string | null; authorKind: string; alertId: string | null; createdAt: Date },
  authors: Map<string, Person>,
) => ({
  id: r.id,
  body: r.body,
  author: personOf(authors, r.authorId),
  authorKind: r.authorKind,
  alertId: r.alertId,
  createdAt: r.createdAt,
});

/** StoredFile keys attached to a record, oldest first. */
export async function fileKeys(refType: string, refIds: string[]) {
  const out = new Map<string, string[]>();
  if (!refIds.length) return out;
  const files = await prisma.storedFile.findMany({
    where: { refType, refId: { in: refIds }, status: 'ATTACHED' },
    orderBy: [{ createdAt: 'asc' }, { key: 'asc' }],
    select: { key: true, refId: true },
  });
  for (const f of files) out.set(f.refId!, [...(out.get(f.refId!) ?? []), f.key]);
  return out;
}

/** ActivityDetail: the item plus the template, the farmer's answers, proof photos, remarks and alerts (English labels). */
export async function activityDetail(row: ItemRow) {
  const todayDay = today();
  const [paths, remarks, alerts, photos] = await Promise.all([
    villagePaths([row.farmer.villageId]),
    prisma.activityRemark.findMany({ where: { activityId: row.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    prisma.scheduleAlert.findMany({
      where: { activityId: row.id },
      orderBy: { createdAt: 'asc' },
      select: { id: true, type: true, status: true, createdAt: true },
    }),
    fileKeys(ACTIVITY_FILE_REF, [row.id]),
  ]);
  const authors = await people(remarks.map((r) => r.authorId));
  const answers = (row.formData ?? {}) as Record<string, string | number | null>;
  return {
    ...toItem(row, paths, todayDay),
    instructions: en(row.scheduleActivity.instructions),
    form: formFieldsOf(row.scheduleActivity.formFields).map((f) => ({
      key: f.key,
      label: f.label.en,
      type: f.type,
      required: !!f.required,
      value: answers[f.key] ?? null,
    })),
    photoKeys: photos.get(row.id) ?? [],
    note: row.note,
    remarks: remarks.map((r) => remarkDto(r, authors)),
    alerts,
    titleI18n: row.scheduleActivity.title as Lang3,
  };
}

// ── Alerts ──────────────────────────────────────────────────────────────────
export const alertInclude = {
  farmer: { select: farmerRefSelect },
  plantation: { select: plantationRefSelect },
  activity: { select: { id: true, dueDate: true, scheduleActivity: { select: { title: true, ...sourceCropSelect } } } },
  remarks: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 },
  _count: { select: { remarks: true } },
} satisfies Prisma.ScheduleAlertInclude;
export type AlertRow = Prisma.ScheduleAlertGetPayload<{ include: typeof alertInclude }>;

export async function toAlerts(rows: AlertRow[]) {
  const [paths, users] = await Promise.all([
    villagePaths(rows.map((r) => r.farmer.villageId)),
    people(rows.flatMap((r) => [r.closedById, r.remarks[0]?.authorId])),
  ]);
  return rows.map((a) => ({
    id: a.id,
    type: a.type,
    status: a.status,
    farmer: farmerRef(a.farmer, paths),
    officer: officerRef(a.farmer),
    distributor: a.farmer.distributor,
    plantation: a.activity ? plantationOf(a.plantation, a.activity.scheduleActivity.schedule.crop) : plantationRef(a.plantation),
    activity: a.activity ? { id: a.activity.id, title: en(a.activity.scheduleActivity.title), dueDate: dayOf(a.activity.dueDate) } : null,
    missedCount: a.missedCount,
    remarkCount: a._count.remarks,
    lastRemark: a.remarks[0] ? { body: a.remarks[0].body, at: a.remarks[0].createdAt, by: personOf(users, a.remarks[0].authorId) } : null,
    createdAt: a.createdAt,
    followedUpAt: a.followedUpAt,
    closedAt: a.closedAt,
    closedBy: personOf(users, a.closedById),
    closeReason: a.closeReason,
  }));
}

/** Closes the alerts matching `where` that are still open / followed up. Returns how many. */
export async function closeAlerts(
  tx: Prisma.TransactionClient,
  where: Prisma.ScheduleAlertWhereInput,
  reason: string,
  closedById: string | null,
  now = new Date(),
) {
  const r = await tx.scheduleAlert.updateMany({
    where: { ...where, status: { not: 'CLOSED' } },
    data: { status: 'CLOSED', closedAt: now, closedById, closeReason: reason },
  });
  return r.count;
}

// ── Plantations and farms ───────────────────────────────────────────────────
export const plantationInclude = {
  farm: { select: { id: true, name: true, areaUnit: { select: { name: true } } } },
  crop: { select: { id: true, name: true } },
  variety: { select: { name: true } },
  season: { select: { id: true, name: true } },
  schedule: { select: { id: true, version: true } },
  activities: {
    where: { supersededAt: null },
    select: { status: true, dueDate: true, windowEndDate: true, missedBeforeRegistration: true, completedLate: true },
  },
} satisfies Prisma.PlantationInclude;
export type PlantationRow = Prisma.PlantationGetPayload<{ include: typeof plantationInclude }>;

export async function toPlantations(rows: PlantationRow[], todayDay = today()) {
  const photos = await fileKeys(
    PLANTATION_FILE_REF,
    rows.map((r) => r.id),
  );
  return rows.map((p) => {
    const { counts, compliancePercent } = tally(p.activities, todayDay);
    return {
      id: p.id,
      farm: { id: p.farm.id, name: p.farm.name },
      crop: p.crop,
      variety: varietyName(p),
      season: p.season,
      plantationDate: dayOf(p.plantationDate),
      area: Number(p.area),
      areaUnit: p.farm.areaUnit?.name ?? null,
      remarks: p.remarks,
      status: p.status,
      harvestedAt: p.harvestedAt,
      photoKeys: photos.get(p.id) ?? [],
      schedule: p.schedule,
      isLateRegistration: p.isLateRegistration,
      missedBeforeRegistration: p.missedBeforeRegistration,
      registeredAt: p.registeredAt,
      updatedAt: p.updatedAt,
      counts,
      compliancePercent,
    };
  });
}
export async function plantationDto(id: string) {
  const p = await prisma.plantation.findUniqueOrThrow({ where: { id }, include: plantationInclude });
  return (await toPlantations([p]))[0]!;
}

export const farmInclude = {
  areaUnit: { select: { name: true } },
  irrigationSource: { select: { name: true } },
  soilType: { select: { name: true } },
  plantations: {
    where: { deletedAt: null },
    include: plantationInclude,
    orderBy: [{ plantationDate: 'desc' }, { createdAt: 'desc' }],
  },
} satisfies Prisma.FarmInclude;
export type FarmRow = Prisma.FarmGetPayload<{ include: typeof farmInclude }>;

export async function toFarms(rows: FarmRow[]) {
  const todayDay = today();
  const paths = await villagePaths(rows.map((f) => f.villageId).filter((x): x is string => !!x));
  const plantations = await toPlantations(
    rows.flatMap((f) => f.plantations),
    todayDay,
  );
  const byId = new Map(plantations.map((p) => [p.id, p]));
  return rows.map((f) => ({
    id: f.id,
    name: f.name,
    village: f.villageId ? { id: f.villageId, path: paths.get(f.villageId) ?? '' } : null,
    latitude: f.latitude === null ? null : Number(f.latitude),
    longitude: f.longitude === null ? null : Number(f.longitude),
    totalArea: Number(f.totalArea),
    areaUnit: f.areaUnit?.name ?? null,
    irrigationSource: f.irrigationSource?.name ?? null,
    soilType: f.soilType?.name ?? null,
    createdAt: f.createdAt,
    plantations: f.plantations.map((p) => byId.get(p.id)!),
  }));
}
export async function farmsOf(farmerId: string) {
  const rows = await prisma.farm.findMany({
    where: { farmerId, deletedAt: null },
    include: farmInclude,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return toFarms(rows);
}

// ── Notifications ───────────────────────────────────────────────────────────
type Db = Prisma.TransactionClient;
/**
 * The farmer's own user when the farmer can be reached: a live farmer profile, ACTIVE, login on, linked to an
 * active, live user (the same rule as the reminders). Otherwise null (nothing is sent).
 */
export async function farmerUser(db: Db, farmerId: string) {
  const f = await db.farmerProfile.findFirst({
    where: { id: farmerId, deletedAt: null, status: 'ACTIVE', loginEnabled: true },
    select: { userId: true },
  });
  if (!f?.userId) return null;
  const u = await db.user.findFirst({ where: { id: f.userId, deletedAt: null, isActive: true }, select: { id: true } });
  return u?.id ?? null;
}
/** The user linked to the farmer's Officer, when there is one. */
export async function officerUser(db: Db, farmer: { officerId: string | null }) {
  if (!farmer.officerId) return null;
  const o = await db.officerProfile.findFirst({ where: { id: farmer.officerId, deletedAt: null }, select: { userId: true } });
  if (!o?.userId) return null;
  const u = await db.user.findFirst({ where: { id: o.userId, deletedAt: null }, select: { id: true } });
  return u?.id ?? null;
}

export async function notifyFarmer(
  db: Db,
  farmerId: string,
  template: 'SCHEDULE_CREATED' | 'SCHEDULE_UPDATED',
  vars: Record<string, string>,
  plantationId: string,
) {
  const userId = await farmerUser(db, farmerId);
  if (!userId) return 0;
  return notify({ template, userIds: [userId], vars, deepLink: { screen: 'PLANTATION_DETAILS', params: { plantationId } } }, db);
}
export async function notifyOfficer(
  db: Db,
  farmer: { id: string; officerId: string | null },
  template: 'ACTIVITY_COMPLETED_OFFICER' | 'ACTIVITY_MISSED_OFFICER' | 'LATE_REGISTRATION_OFFICER',
  vars: Record<string, string>,
) {
  const userId = await officerUser(db, farmer);
  if (!userId) return 0;
  return notify({ template, userIds: [userId], vars, deepLink: { screen: 'FARMER_DETAILS', params: { farmerId: farmer.id } } }, db);
}

// ── File access ─────────────────────────────────────────────────────────────
/**
 * Plantation photos and activity proof photos open for the farmer's own user, Super Admin and the uploader
 * (filesService.canOpen), and for farmers:view or schedule_monitoring:view with scope ALL, or OWN when the
 * farmer was created by the caller. Never for a deleted farmer.
 */
async function mayOpenFarmerScheduleFile(access: AccessContext, farmerId: string | undefined) {
  if (!farmerId) return false;
  const f = await prisma.farmerProfile.findFirst({ where: { id: farmerId, deletedAt: null }, select: { userId: true, createdById: true } });
  if (!f) return false;
  if (f.userId && f.userId === access.userId) return true;
  return ['farmers:view', 'schedule_monitoring:view'].some((key) => {
    const scope = access.scopeOf(key);
    return scope === 'ALL' || (scope === 'OWN' && f.createdById === access.userId);
  });
}
registerFileAccess(PLANTATION_FILE_REF, async (access, refId) => {
  const p = await prisma.plantation.findUnique({ where: { id: refId }, select: { farmerId: true } });
  return mayOpenFarmerScheduleFile(access, p?.farmerId);
});
registerFileAccess(ACTIVITY_FILE_REF, async (access, refId) => {
  const a = await prisma.plantationActivity.findUnique({ where: { id: refId }, select: { farmerId: true } });
  return mayOpenFarmerScheduleFile(access, a?.farmerId);
});
