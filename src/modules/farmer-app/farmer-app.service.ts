import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService } from '../files/files.service';
import { fullName } from '../farmers/farmers.shared';
import { PROFILE_ROLE } from '../profiles/profiles.shared';
import { afterCommitPushes } from '../notifications/notifications.engine';
import { assignSchedule, lockCropShared, maxPastDays } from '../schedules/schedules.engine';
import {
  ACTIVITY_ENTITY,
  ACTIVITY_FILE_REF,
  addDays,
  apiStatus,
  closeAlerts,
  dateOf,
  dayOf,
  DEVICE_CLOCK_SKEW_MINUTES,
  displayDay,
  en,
  farmInclude,
  fileKeys,
  formFieldsOf,
  inLang,
  istDateOf,
  MAX_FUTURE_DAYS,
  MAX_PHOTOS,
  notifyFarmer,
  notifyOfficer,
  OFFLINE_SYNC_DAYS,
  PLANTATION_ENTITY,
  PLANTATION_FILE_REF,
  plantationDto,
  plantationInclude,
  ScheduleAudit,
  statusWhere,
  today,
  toFarms,
  toPlantations,
  type FormFieldDef,
} from '../schedules/schedules.shared';
import { getSetting } from '../settings/settings.service';
import type { CompleteInput, FarmInput, PlantationInput, ScheduleQuery, UpdateFarmInput } from './farmer-app.validator';

/**
 * The Farmer app's farms, plantations and crop schedule (Development Plan F5 / F6; Farmer App M5 / M6). Role-based:
 * the caller must hold FARMER and be linked to a live, ACTIVE farmer profile with login on. Registering a
 * plantation generates its schedule in the same transaction (schedule engine). Remarks, alerts and private data
 * are never returned here.
 */
export interface OwnFarmer {
  id: string;
  userId: string;
  firstName: string;
  lastName: string | null;
  villageId: string;
  officerId: string | null;
  language: string | null;
}

const FARM_ENTITY = 'farm';
/** Registration messages (Farmer App FRM:431 / FRM:1098). */
export const PLANTATION_WITH_SCHEDULE = 'Plantation registered successfully. Your crop schedule has been created.';
export const PLANTATION_WITHOUT_SCHEDULE = 'Schedule for this crop will be available soon.';

async function masterIssue(id: string | null | undefined, type: string, field: string, label: string, keep?: string | null) {
  if (!id) return null;
  const m = await prisma.masterValue.findUnique({ where: { id }, select: { type: true, isActive: true } });
  if (!m || m.type !== type || (!m.isActive && id !== keep)) return { field, message: `Choose a ${label} from the list` };
  return null;
}
async function villageIssue(id: string | null | undefined, keep?: string | null) {
  if (!id || id === keep) return null;
  const v = await prisma.location.findUnique({ where: { id }, select: { level: true, isActive: true, deletedAt: true } });
  if (!v || v.level !== 'VILLAGE' || !v.isActive || v.deletedAt)
    return { field: 'body.villageId', message: 'Choose a village from the list' };
  return null;
}
const fail = (issues: (ErrorDetail | null)[]) => {
  const list = issues.filter((x): x is ErrorDetail => !!x);
  if (list.length) throw new ValidationError(list);
};
const isUniqueViolation = (err: unknown) =>
  (err as { code?: string })?.code === 'P2002' || /unique/i.test(String((err as Error)?.message ?? ''));
const DUPLICATE_FARM = 'You already have a farm with this name';

async function findFarm(farmerId: string, id: string) {
  const f = await prisma.farm.findFirst({ where: { id, farmerId, deletedAt: null } });
  if (!f) throw new NotFoundError('Farm');
  return f;
}
async function findPlantation(farmerId: string, id: string) {
  const p = await prisma.plantation.findFirst({ where: { id, farmerId, deletedAt: null } });
  if (!p) throw new NotFoundError('Plantation');
  return p;
}

/**
 * Why an activity cannot be completed now (409 message), or null. `offlineOnTime`: the farmer submitted it on
 * the device inside its window (see offlineOnTime), so neither the early nor the late rule applies.
 */
async function completionBlock(
  row: { status: string; dueDate: Date; windowEndDate: Date; supersededAt: Date | null },
  plantationStatus: string,
  todayDay: string,
  offlineOnTime = false,
) {
  if (row.supersededAt) return 'This activity was replaced (crop correction, a newer schedule version or harvest).';
  if (plantationStatus !== 'ACTIVE') return 'This plantation is harvested.';
  if (row.status === 'COMPLETED') return 'This activity is already completed.';
  if (offlineOnTime) return null;
  const due = dayOf(row.dueDate);
  if (row.status === 'PENDING' && todayDay < due && !(await getSetting<boolean>('schedule.allowEarlyCompletion')))
    return `This activity is scheduled for ${displayDay(due)}. You can complete it on or after that date.`;
  if ((row.status === 'MISSED' || todayDay > dayOf(row.windowEndDate)) && !(await getSetting<boolean>('schedule.allowLateSubmission')))
    return 'The completion window for this activity has ended.';
  return null;
}

/**
 * Offline completion (Farmer App FRM:601): `submittedAtDevice` counts — and becomes the completion time — when
 * it is not in the future (≤ now + DEVICE_CLOCK_SKEW_MINUTES), not before the plantation was registered, its IST
 * date lies within [due date, window end], and the request arrives at most OFFLINE_SYNC_DAYS after the window
 * end. Then the activity is on time even if the Missed job already marked it MISSED. Otherwise null.
 */
function offlineOnTime(
  row: { dueDate: Date; windowEndDate: Date },
  registeredAt: Date,
  submittedAtDevice: string | undefined,
  now: Date,
  todayDay: string,
) {
  if (!submittedAtDevice) return null;
  const dev = new Date(submittedAtDevice);
  if (Number.isNaN(dev.getTime()) || dev.getTime() > now.getTime() + DEVICE_CLOCK_SKEW_MINUTES * 60_000) return null;
  if (dev.getTime() < registeredAt.getTime()) return null;
  const devDay = istDateOf(dev);
  const end = dayOf(row.windowEndDate);
  if (devDay < dayOf(row.dueDate) || devDay > end || todayDay > addDays(end, OFFLINE_SYNC_DAYS)) return null;
  return dev.getTime() > now.getTime() ? now : dev;
}

const activityInclude = {
  scheduleActivity: {
    select: { title: true, instructions: true, formFields: true, photoRequired: true, attachmentKey: true, productIds: true },
  },
  plantation: {
    select: {
      id: true,
      status: true,
      registeredAt: true,
      crop: { select: { id: true, name: true } },
      farm: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.PlantationActivityInclude;
type ActivityRow = Prisma.PlantationActivityGetPayload<{ include: typeof activityInclude }>;

function activityItem(r: ActivityRow, lang: string | null, todayDay: string) {
  return {
    id: r.id,
    title: inLang(r.scheduleActivity.title, lang),
    dayOffset: r.dayOffset,
    dueDate: dayOf(r.dueDate),
    windowEndDate: dayOf(r.windowEndDate),
    status: apiStatus(r, todayDay),
    missedBeforeRegistration: r.missedBeforeRegistration,
    completedAt: r.completedAt,
    completedLate: r.completedLate,
    photoRequired: r.scheduleActivity.photoRequired,
    plantation: { id: r.plantation.id, status: r.plantation.status, crop: r.plantation.crop, farm: r.plantation.farm },
  };
}

/** Checks the answers against the template's form fields; returns the stored { key: value }. */
function checkForm(fields: FormFieldDef[], data: Record<string, string | number | null>) {
  const issues: ErrorDetail[] = [];
  const out: Record<string, string | number> = {};
  for (const key of Object.keys(data))
    if (!fields.some((f) => f.key === key)) issues.push({ field: `body.formData.${key}`, message: 'Unknown field' });
  for (const f of fields) {
    const field = `body.formData.${f.key}`;
    const raw = data[f.key];
    const empty = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
    if (empty) {
      if (f.required) issues.push({ field, message: `${f.label.en} is required` });
      continue;
    }
    if (f.type === 'NUMBER') {
      const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isFinite(n)) issues.push({ field, message: `${f.label.en} must be a number` });
      else out[f.key] = n;
    } else if (f.type === 'DROPDOWN') {
      const v = String(raw).trim();
      if (!(f.options ?? []).some((o) => o.value === v)) issues.push({ field, message: `Choose a ${f.label.en} from the list` });
      else out[f.key] = v;
    } else {
      out[f.key] = String(raw).trim();
    }
  }
  if (issues.length) throw new ValidationError(issues, 'Check the completion form');
  return out;
}

export const farmerAppService = {
  /** The caller's own farmer: FARMER role, a live linked profile, ACTIVE, login on (403 otherwise). */
  async resolve(access: AccessContext): Promise<OwnFarmer> {
    if (!access.roles.some((r) => r.code === PROFILE_ROLE.farmer)) throw new ForbiddenError('This API is for farmers only');
    const f = await prisma.farmerProfile.findFirst({
      where: { userId: access.userId, deletedAt: null },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        villageId: true,
        officerId: true,
        language: true,
        status: true,
        loginEnabled: true,
      },
    });
    if (!f) throw new ForbiddenError('No farmer profile is linked to your account');
    if (f.status !== 'ACTIVE') throw new ForbiddenError(`Your farmer account is ${f.status.toLowerCase()}`);
    if (!f.loginEnabled) throw new ForbiddenError('Login is turned off for your farmer account');
    return { ...f, userId: access.userId };
  },

  /** Lists for the farm and plantation forms (active values only). */
  async plantationOptions() {
    const [crops, masters] = await Promise.all([
      prisma.crop.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          varieties: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, name: true } },
          schedules: { where: { status: 'PUBLISHED' }, select: { id: true } },
        },
      }),
      prisma.masterValue.findMany({
        where: { type: { in: ['season', 'land_unit', 'irrigation_source', 'soil_type'] }, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, type: true },
      }),
    ]);
    const of = (type: string) => masters.filter((m) => m.type === type).map(({ id, name }) => ({ id, name }));
    return {
      crops: crops.map((c) => ({ id: c.id, name: c.name, hasSchedule: c.schedules.length > 0, varieties: c.varieties })),
      seasons: of('season'),
      landUnits: of('land_unit'),
      irrigationSources: of('irrigation_source'),
      soilTypes: of('soil_type'),
    };
  },

  // ── Farms ─────────────────────────────────────────────────────────────────
  async farms(me: OwnFarmer) {
    const rows = await prisma.farm.findMany({
      where: { farmerId: me.id, deletedAt: null },
      include: farmInclude,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return toFarms(rows);
  },

  async farm(me: OwnFarmer, id: string) {
    await findFarm(me.id, id);
    return (await toFarms([await prisma.farm.findUniqueOrThrow({ where: { id }, include: farmInclude })]))[0]!;
  },

  async createFarm(access: AccessContext, me: OwnFarmer, input: FarmInput, client: ClientInfo) {
    const max = await getSetting<number>('farms.maxPerFarmer');
    if ((await prisma.farm.count({ where: { farmerId: me.id, deletedAt: null } })) >= max)
      throw new ValidationError([{ field: 'body', message: `You can add up to ${max} farms` }], `You can add up to ${max} farms`);
    fail([
      await villageIssue(input.villageId),
      await masterIssue(input.areaUnitId, 'land_unit', 'body.areaUnitId', 'area unit'),
      await masterIssue(input.irrigationSourceId, 'irrigation_source', 'body.irrigationSourceId', 'irrigation source'),
      await masterIssue(input.soilTypeId, 'soil_type', 'body.soilTypeId', 'soil type'),
    ]);
    if (await prisma.farm.findFirst({ where: { farmerId: me.id, deletedAt: null, name: { equals: input.name, mode: 'insensitive' } } }))
      throw new ConflictError(DUPLICATE_FARM);
    let id: string;
    try {
      id = await prisma.$transaction(async (tx) => {
        const f = await tx.farm.create({
          data: {
            farmerId: me.id,
            name: input.name,
            villageId: input.villageId ?? me.villageId,
            latitude: input.latitude ?? null,
            longitude: input.longitude ?? null,
            totalArea: input.totalArea,
            areaUnitId: input.areaUnitId,
            irrigationSourceId: input.irrigationSourceId ?? null,
            soilTypeId: input.soilTypeId ?? null,
            createdById: access.userId,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: ScheduleAudit.FARM_CREATED,
            entityType: FARM_ENTITY,
            entityId: f.id,
            newValues: { farmerId: me.id, ...input },
            client,
          },
          tx,
        );
        return f.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictError(DUPLICATE_FARM);
      throw err;
    }
    return this.farm(me, id);
  },

  async updateFarm(access: AccessContext, me: OwnFarmer, id: string, input: UpdateFarmInput, client: ClientInfo) {
    const f = await findFarm(me.id, id);
    fail([
      await villageIssue(input.villageId, f.villageId),
      await masterIssue(input.areaUnitId, 'land_unit', 'body.areaUnitId', 'area unit', f.areaUnitId),
      await masterIssue(
        input.irrigationSourceId,
        'irrigation_source',
        'body.irrigationSourceId',
        'irrigation source',
        f.irrigationSourceId,
      ),
      await masterIssue(input.soilTypeId, 'soil_type', 'body.soilTypeId', 'soil type', f.soilTypeId),
    ]);
    if (input.latitude !== undefined && input.longitude === undefined && (input.latitude === null) !== (f.longitude === null))
      throw new ValidationError([{ field: 'body.latitude', message: 'Give both latitude and longitude, or neither' }]);
    if (input.longitude !== undefined && input.latitude === undefined && (input.longitude === null) !== (f.latitude === null))
      throw new ValidationError([{ field: 'body.latitude', message: 'Give both latitude and longitude, or neither' }]);
    if (
      input.name &&
      (await prisma.farm.findFirst({
        where: { farmerId: me.id, deletedAt: null, NOT: { id }, name: { equals: input.name, mode: 'insensitive' } },
      }))
    )
      throw new ConflictError(DUPLICATE_FARM);
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sct_farms WHERE id = ${id}::uuid FOR UPDATE`;
        if (input.totalArea !== undefined) {
          const used = await tx.plantation.aggregate({ where: { farmId: id, status: 'ACTIVE', deletedAt: null }, _sum: { area: true } });
          if (Number(used._sum.area ?? 0) > input.totalArea)
            throw new ValidationError([
              { field: 'body.totalArea', message: 'The farm area is less than the area of its active plantations' },
            ]);
        }
        const data: Prisma.FarmUncheckedUpdateInput = {};
        for (const k of Object.keys(input) as (keyof UpdateFarmInput)[])
          if (input[k] !== undefined) (data as Record<string, unknown>)[k] = input[k];
        if (input.villageId === null) data.villageId = me.villageId;
        await tx.farm.update({ where: { id }, data });
        await auditService.log(
          {
            actorId: access.userId,
            action: ScheduleAudit.FARM_UPDATED,
            entityType: FARM_ENTITY,
            entityId: id,
            oldValues: Object.fromEntries(
              Object.keys(data).map((k) => {
                const v = (f as Record<string, unknown>)[k];
                return [k, v instanceof Prisma.Decimal ? Number(v) : v];
              }),
            ),
            newValues: data as Record<string, unknown>,
            client,
          },
          tx,
        );
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictError(DUPLICATE_FARM);
      throw err;
    }
    return this.farm(me, id);
  },

  /** Soft delete; refused while the farm has plantations (any status). */
  async removeFarm(access: AccessContext, me: OwnFarmer, id: string, client: ClientInfo) {
    const f = await findFarm(me.id, id);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_farms WHERE id = ${id}::uuid FOR UPDATE`;
      if (await tx.plantation.count({ where: { farmId: id, deletedAt: null } }))
        throw new ConflictError('This farm has plantations. Delete or harvest them first, or contact your Officer.');
      await tx.farm.update({ where: { id }, data: { deletedAt: new Date() } });
      await auditService.log(
        {
          actorId: access.userId,
          action: ScheduleAudit.FARM_DELETED,
          entityType: FARM_ENTITY,
          entityId: id,
          oldValues: { farmerId: me.id, name: f.name },
          client,
        },
        tx,
      );
    });
  },

  // ── Plantations ───────────────────────────────────────────────────────────
  async plantations(me: OwnFarmer, status?: 'ACTIVE' | 'HARVESTED') {
    const rows = await prisma.plantation.findMany({
      where: { farmerId: me.id, deletedAt: null, ...(status ? { status } : {}) },
      include: plantationInclude,
      orderBy: [{ plantationDate: 'desc' }, { createdAt: 'desc' }],
    });
    return toPlantations(rows);
  },

  async plantation(me: OwnFarmer, id: string) {
    await findPlantation(me.id, id);
    return plantationDto(id);
  },

  /**
   * F5.7: registers a plantation and generates its schedule in the same transaction. Activities whose window
   * ended before today are created MISSED (missed before registration) and raise a Late Registration alert;
   * a crop without a published schedule raises a No Schedule alert.
   */
  async createPlantation(access: AccessContext, me: OwnFarmer, input: PlantationInput, client: ClientInfo) {
    const todayDay = today();
    const farm = await prisma.farm.findFirst({ where: { id: input.farmId, farmerId: me.id, deletedAt: null } });
    const crop = await prisma.crop.findUnique({ where: { id: input.cropId }, select: { id: true, name: true, isActive: true } });
    const issues: (ErrorDetail | null)[] = [
      farm ? null : { field: 'body.farmId', message: 'Choose one of your farms' },
      crop?.isActive ? null : { field: 'body.cropId', message: 'Choose a crop from the list' },
      await masterIssue(input.seasonId, 'season', 'body.seasonId', 'season'),
    ];
    if (input.varietyId) {
      const v = await prisma.cropVariety.findUnique({ where: { id: input.varietyId }, select: { cropId: true, isActive: true } });
      if (!v || v.cropId !== input.cropId || !v.isActive)
        issues.push({ field: 'body.varietyId', message: 'Choose a variety of this crop' });
    }
    if (input.plantationDate > addDays(todayDay, MAX_FUTURE_DAYS))
      issues.push({ field: 'body.plantationDate', message: `The plantation date can be at most ${MAX_FUTURE_DAYS} days ahead` });
    // Past dates: up to the schedule duration (1,095 days without one; perennial crops at least 1,095 days).
    const maxPast = crop ? await maxPastDays(prisma, crop.id) : 0;
    if (crop && input.plantationDate < addDays(todayDay, -maxPast))
      issues.push({ field: 'body.plantationDate', message: `The plantation date can be at most ${maxPast} days ago for this crop` });
    fail(issues);

    const id = await afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          // The farm row serialises plantations of one farm (area total, duplicates); the crop row (shared)
          // serialises against a publish of the crop's schedule, so the plantation gets the version it leaves.
          await tx.$queryRaw`SELECT id FROM sct_farms WHERE id = ${input.farmId}::uuid FOR UPDATE`;
          await lockCropShared(tx, input.cropId);
          const used = await tx.plantation.aggregate({
            where: { farmId: input.farmId, status: 'ACTIVE', deletedAt: null },
            _sum: { area: true },
          });
          if (Number(used._sum.area ?? 0) + input.area > Number(farm!.totalArea) + 1e-9)
            throw new ValidationError([{ field: 'body.area', message: 'Plantation area exceeds available farm area' }]);
          const same = await tx.plantation.findMany({
            where: { farmId: input.farmId, cropId: input.cropId, seasonId: input.seasonId, status: 'ACTIVE', deletedAt: null },
            select: { varietyId: true, varietyText: true },
          });
          const key = (v: { varietyId?: string | null; varietyText?: string | null }) =>
            v.varietyId ?? (v.varietyText ? `t:${v.varietyText.toUpperCase()}` : '');
          if (same.some((s) => key(s) === key(input)))
            throw new ConflictError('This crop and variety is already active on this farm for this season');
          const p = await tx.plantation.create({
            data: {
              farmerId: me.id,
              farmId: input.farmId,
              cropId: input.cropId,
              varietyId: input.varietyId ?? null,
              varietyText: input.varietyText,
              seasonId: input.seasonId,
              plantationDate: dateOf(input.plantationDate),
              area: input.area,
              remarks: input.remarks,
              createdById: access.userId,
              updatedById: access.userId,
            },
          });
          await filesService.attach(access, input.photoFileKeys, ['PLANTATION_PHOTO'], { type: PLANTATION_FILE_REF, id: p.id }, tx);
          const r = await assignSchedule(tx, p.id, access.userId, todayDay);
          if (r.schedule) await notifyFarmer(tx, me.id, 'SCHEDULE_CREATED', { crop: crop!.name, count: String(r.generated.created) }, p.id);
          await auditService.log(
            {
              actorId: access.userId,
              action: ScheduleAudit.PLANTATION_REGISTERED,
              entityType: PLANTATION_ENTITY,
              entityId: p.id,
              newValues: {
                farmerId: me.id,
                farmId: input.farmId,
                cropId: input.cropId,
                crop: crop!.name,
                plantationDate: input.plantationDate,
                area: input.area,
                scheduleVersion: r.schedule?.version ?? null,
                ...r.generated,
              },
              client,
            },
            tx,
          );
          return p.id;
        },
        { timeout: 60_000 },
      ),
    );
    const p = await prisma.plantation.findUniqueOrThrow({ where: { id }, include: { schedule: { select: { version: true } } } });
    const rows = await prisma.plantationActivity.findMany({
      where: { plantationId: id, supersededAt: null },
      select: { status: true, dueDate: true, windowEndDate: true },
    });
    return {
      plantationId: id,
      message: p.schedule ? PLANTATION_WITH_SCHEDULE : PLANTATION_WITHOUT_SCHEDULE,
      scheduleAssigned: !!p.schedule,
      scheduleVersion: p.schedule?.version ?? null,
      isLateRegistration: p.isLateRegistration,
      missedBeforeRegistration: p.missedBeforeRegistration,
      dueToday: rows.filter((r) => apiStatus(r, todayDay) === 'DUE_TODAY').length,
      upcomingActivities: rows.filter((r) => apiStatus(r, todayDay) === 'UPCOMING').length,
    };
  },

  /**
   * F5.9: Mark Harvested. Reminders and Missed marking stop. Activities not yet due (due after the harvest day)
   * no longer apply: they are superseded (kept as history, never counted). Activities already due stay PENDING:
   * they show as Due Today until their window ends and as Missed after it (they were due while the crop stood).
   */
  async harvest(access: AccessContext, me: OwnFarmer, id: string, client: ClientInfo) {
    await findPlantation(me.id, id);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_plantations WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
      const cur = await tx.plantation.findUniqueOrThrow({ where: { id } });
      if (cur.status === 'HARVESTED') throw new ConflictError('This plantation is already harvested');
      const now = new Date();
      await tx.plantation.update({ where: { id }, data: { status: 'HARVESTED', harvestedAt: now, updatedById: access.userId } });
      const notDue = await tx.plantationActivity.updateMany({
        where: { plantationId: id, supersededAt: null, status: 'PENDING', dueDate: { gt: dateOf(today(now)) } },
        data: { supersededAt: now },
      });
      await auditService.log(
        {
          actorId: access.userId,
          action: ScheduleAudit.PLANTATION_HARVESTED,
          entityType: PLANTATION_ENTITY,
          entityId: id,
          newValues: { farmerId: me.id, notDueSuperseded: notDue.count },
          client,
        },
        tx,
      );
    });
    return plantationDto(id);
  },

  /** Soft delete, refused once any activity was completed; its open alerts close. */
  async removePlantation(access: AccessContext, me: OwnFarmer, id: string, client: ClientInfo) {
    const p = await findPlantation(me.id, id);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_plantations WHERE id = ${id}::uuid FOR UPDATE`;
      if (await tx.plantationActivity.count({ where: { plantationId: id, status: 'COMPLETED' } }))
        throw new ConflictError('This plantation has schedule records. Please contact your Officer.');
      const now = new Date();
      await tx.plantation.update({ where: { id }, data: { deletedAt: now, updatedById: access.userId } });
      const closed = await closeAlerts(tx, { plantationId: id }, 'Plantation deleted', access.userId, now);
      await auditService.log(
        {
          actorId: access.userId,
          action: ScheduleAudit.PLANTATION_DELETED,
          entityType: PLANTATION_ENTITY,
          entityId: id,
          oldValues: { farmerId: me.id, cropId: p.cropId, plantationDate: dayOf(p.plantationDate) },
          newValues: { alertsClosed: closed },
          client,
        },
        tx,
      );
    });
  },

  // ── Schedule ──────────────────────────────────────────────────────────────
  async schedule(me: OwnFarmer, q: ScheduleQuery) {
    const todayDay = today();
    const rows = await prisma.plantationActivity.findMany({
      where: {
        farmerId: me.id,
        supersededAt: null,
        plantation: { deletedAt: null },
        ...(q.plantationId ? { plantationId: q.plantationId } : {}),
        ...(q.status?.length ? { OR: statusWhere(q.status, todayDay) } : {}),
      },
      include: activityInclude,
      orderBy: [{ dueDate: 'asc' }, { dayOffset: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((r) => activityItem(r, me.language, todayDay));
  },

  async activity(me: OwnFarmer, id: string) {
    const todayDay = today();
    const r = await prisma.plantationActivity.findFirst({
      where: { id, farmerId: me.id, supersededAt: null, plantation: { deletedAt: null } },
      include: activityInclude,
    });
    if (!r) throw new NotFoundError('Activity');
    const lang = me.language;
    const photoRequired = r.scheduleActivity.photoRequired;
    const productIds = r.scheduleActivity.productIds;
    const [photos, products, officer] = await Promise.all([
      fileKeys(ACTIVITY_FILE_REF, [r.id]),
      productIds.length
        ? prisma.product.findMany({
            where: { id: { in: productIds } },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
            select: { id: true, name: true, translations: true },
          })
        : [],
      me.officerId
        ? prisma.officerProfile.findFirst({
            where: { id: me.officerId, deletedAt: null },
            select: { firstName: true, lastName: true, mobile: true },
          })
        : null,
    ]);
    return {
      ...activityItem(r, lang, todayDay),
      instructions: inLang(r.scheduleActivity.instructions, lang),
      formFields: formFieldsOf(r.scheduleActivity.formFields).map((f) => ({
        key: f.key,
        label: inLang(f.label, lang),
        type: f.type,
        required: !!f.required,
        options: f.type === 'DROPDOWN' ? (f.options ?? []) : undefined,
      })),
      minPhotos: photoRequired ? 1 : 0,
      maxPhotos: MAX_PHOTOS,
      attachmentKey: r.scheduleActivity.attachmentKey,
      canComplete: !(await completionBlock(r, r.plantation.status, todayDay)),
      formData: r.formData ?? null,
      note: r.note,
      photoKeys: photos.get(r.id) ?? [],
      /** The SCT products linked to the activity (name in the farmer's language, English fallback). */
      products: products.map((x) => ({
        id: x.id,
        name: (lang && (x.translations as Record<string, { name?: string } | undefined>)[lang]?.name) || x.name,
      })),
      /** The farmer's Officer, to call about the activity; null without one. */
      officer: officer ? { name: fullName(officer), mobile: officer.mobile } : null,
    };
  },

  /**
   * F6.4: completes a PENDING activity (or a MISSED one when late submission is allowed, or when the farmer
   * submitted it offline inside its window: see offlineOnTime).
   */
  async complete(access: AccessContext, me: OwnFarmer, id: string, input: CompleteInput, client: ClientInfo) {
    const started = new Date();
    const todayDay = today(started);
    const r = await prisma.plantationActivity.findFirst({
      where: { id, farmerId: me.id, plantation: { deletedAt: null } },
      include: activityInclude,
    });
    if (!r) throw new NotFoundError('Activity');
    const offline = offlineOnTime(r, r.plantation.registeredAt, input.submittedAtDevice, started, todayDay);
    const block = await completionBlock(r, r.plantation.status, todayDay, !!offline);
    if (block) throw new ConflictError(block);
    const fields = formFieldsOf(r.scheduleActivity.formFields);
    const formData = checkForm(fields, input.formData);
    const min = r.scheduleActivity.photoRequired ? 1 : 0;
    if (input.photoFileKeys.length < min)
      throw new ValidationError([{ field: 'body.photoFileKeys', message: `Add ${min}–${MAX_PHOTOS} photos` }], 'Check the completion form');
    const late = !offline && (r.status === 'MISSED' || todayDay > dayOf(r.windowEndDate));
    const completedAt = await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        // Plantation first (shared: a correction, harvest or schedule version applied waits, and vice versa), then the row.
        await tx.$queryRaw`SELECT id FROM sct_plantations WHERE id = ${r.plantationId}::uuid FOR SHARE`;
        const plantation = await tx.plantation.findUniqueOrThrow({
          where: { id: r.plantationId },
          select: { status: true, deletedAt: true },
        });
        if (plantation.deletedAt) throw new NotFoundError('Activity');
        if (plantation.status !== 'ACTIVE') throw new ConflictError('This plantation is harvested.');
        await tx.$queryRaw`SELECT id FROM sct_plantation_activities WHERE id = ${id}::uuid FOR UPDATE`;
        const cur = await tx.plantationActivity.findUnique({ where: { id } });
        if (
          !cur ||
          cur.status !== r.status ||
          cur.supersededAt ||
          cur.dueDate.getTime() !== r.dueDate.getTime() ||
          cur.windowEndDate.getTime() !== r.windowEndDate.getTime()
        )
          throw new ConflictError(
            cur?.status === 'COMPLETED' ? 'This activity is already completed.' : 'This activity changed. Reload it and try again.',
          );
        const now = new Date();
        const at = offline ?? now;
        await filesService.attach(access, input.photoFileKeys, ['ACTIVITY_PROOF_PHOTO'], { type: ACTIVITY_FILE_REF, id }, tx);
        await tx.plantationActivity.update({
          where: { id },
          data: { status: 'COMPLETED', completedAt: at, completedLate: late, formData, note: input.note, submittedById: access.userId },
        });
        if (r.status === 'MISSED')
          await closeAlerts(
            tx,
            { activityId: id, type: 'MISSED_ACTIVITY' },
            offline ? 'Completed offline in time' : 'Completed late',
            null,
            now,
          );
        await notifyOfficer(tx, { id: me.id, officerId: me.officerId }, 'ACTIVITY_COMPLETED_OFFICER', {
          farmerName: fullName(me),
          activity: en(r.scheduleActivity.title),
          crop: r.plantation.crop.name,
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: ScheduleAudit.ACTIVITY_COMPLETED,
            entityType: ACTIVITY_ENTITY,
            entityId: id,
            oldValues: { status: r.status },
            newValues: {
              status: 'COMPLETED',
              completedLate: late,
              farmerId: me.id,
              plantationId: r.plantationId,
              photos: input.photoFileKeys.length,
              ...(input.submittedAtDevice ? { submittedAtDevice: input.submittedAtDevice, offlineOnTime: !!offline } : {}),
            },
            client,
          },
          tx,
        );
        return at;
      }),
    );
    return { status: 'COMPLETED' as const, completedAt, completedLate: late };
  },
};
