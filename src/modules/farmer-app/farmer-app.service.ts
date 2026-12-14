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
  displayDay,
  en,
  farmInclude,
  fileKeys,
  formFieldsOf,
  inLang,
  MAX_FUTURE_DAYS,
  MAX_PHOTOS,
  notifyFarmer,
  notifyOfficer,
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
import { attachmentsOf, decorateFarms, decoratePlantations, fileUrl, plantationLabel } from './farm-extra.shared';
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
 * Why an activity cannot be completed now (409 message), or null. Always decided by the server's IST date: a
 * device submission time is never used (SCT Q140).
 */
async function completionBlock(
  row: { status: string; dueDate: Date; windowEndDate: Date; supersededAt: Date | null },
  plantationStatus: string,
  todayDay: string,
) {
  if (row.supersededAt) return 'This activity was replaced (crop correction, a newer schedule version or harvest).';
  if (plantationStatus !== 'ACTIVE') return 'This plantation is harvested.';
  if (row.status === 'COMPLETED') return 'This activity is already completed.';
  const due = dayOf(row.dueDate);
  if (row.status === 'PENDING' && todayDay < due && !(await getSetting<boolean>('schedule.allowEarlyCompletion')))
    return `This activity is scheduled for ${displayDay(due)}. You can complete it on or after that date.`;
  if ((row.status === 'MISSED' || todayDay > dayOf(row.windowEndDate)) && !(await getSetting<boolean>('schedule.allowLateSubmission')))
    return 'The completion window for this activity has ended.';
  return null;
}

export const activityInclude = {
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
export type ActivityRow = Prisma.PlantationActivityGetPayload<{ include: typeof activityInclude }>;

/** One activity of the farmer's schedule (/farmer/schedule, F6.2, F6.3). dayNumber / cropName / plantationName: doc names. */
export function activityItem(r: ActivityRow, lang: string | null, todayDay: string) {
  const plantationName = plantationLabel(r.plantation.crop, r.plantation.farm);
  return {
    id: r.id,
    title: inLang(r.scheduleActivity.title, lang),
    dayOffset: r.dayOffset,
    dayNumber: r.dayOffset,
    dueDate: dayOf(r.dueDate),
    windowEndDate: dayOf(r.windowEndDate),
    status: apiStatus(r, todayDay),
    missedBeforeRegistration: r.missedBeforeRegistration,
    completedAt: r.completedAt,
    completedLate: r.completedLate,
    photoRequired: r.scheduleActivity.photoRequired,
    cropName: r.plantation.crop.name,
    plantationName,
    plantation: {
      id: r.plantation.id,
      name: plantationName,
      cropName: r.plantation.crop.name,
      status: r.plantation.status,
      crop: r.plantation.crop,
      farm: r.plantation.farm,
    },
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
    return decorateFarms(rows, await toFarms(rows));
  },

  async farm(me: OwnFarmer, id: string) {
    await findFarm(me.id, id);
    const rows = [await prisma.farm.findUniqueOrThrow({ where: { id }, include: farmInclude })];
    return (await decorateFarms(rows, await toFarms(rows)))[0]!;
  },

  async createFarm(access: AccessContext, me: OwnFarmer, input: FarmInput, client: ClientInfo) {
    // Settings → farms.maxPerFarmer: 0 = no limit (SCT Q108).
    const max = await getSetting<number>('farms.maxPerFarmer');
    if (max > 0 && (await prisma.farm.count({ where: { farmerId: me.id, deletedAt: null } })) >= max)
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
    return decoratePlantations(await toPlantations(rows));
  },

  /** F5.8. `baseUrl` (the request's API base) signs photos[].url; without it the URLs are null. */
  async plantation(me: OwnFarmer, id: string, baseUrl?: string) {
    await findPlantation(me.id, id);
    return (await decoratePlantations([await plantationDto(id)], baseUrl))[0]!;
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
   * `opts.harvestDate` (YYYY-MM-DD IST, optional): an earlier harvest day (not before the plantation date, not in the
   * future); then harvestedAt is 00:00 IST of that day and PENDING activities due after it are superseded.
   */
  async harvest(
    access: AccessContext,
    me: OwnFarmer,
    id: string,
    client: ClientInfo,
    opts: { harvestDate?: unknown; baseUrl?: string } = {},
  ) {
    const p = await findPlantation(me.id, id);
    const todayDay = today();
    const harvestDay = opts.harvestDate === undefined || opts.harvestDate === null ? todayDay : String(opts.harvestDate);
    if (opts.harvestDate !== undefined && opts.harvestDate !== null) {
      const bad = (message: string) => new ValidationError([{ field: 'body.harvestDate', message }]);
      if (typeof opts.harvestDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(harvestDay) || dayOf(dateOf(harvestDay)) !== harvestDay)
        throw bad('Use YYYY-MM-DD');
      if (harvestDay > todayDay) throw bad('The harvest date cannot be in the future');
      if (harvestDay < dayOf(p.plantationDate)) throw bad('The harvest date cannot be before the plantation date');
    }
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_plantations WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
      const cur = await tx.plantation.findUniqueOrThrow({ where: { id } });
      if (cur.status === 'HARVESTED') throw new ConflictError('This plantation is already harvested');
      const now = new Date();
      const harvestedAt = harvestDay < today(now) ? new Date(`${harvestDay}T00:00:00+05:30`) : now;
      await tx.plantation.update({ where: { id }, data: { status: 'HARVESTED', harvestedAt, updatedById: access.userId } });
      const notDue = await tx.plantationActivity.updateMany({
        where: {
          plantationId: id,
          supersededAt: null,
          status: 'PENDING',
          dueDate: { gt: dateOf(harvestDay < today(now) ? harvestDay : today(now)) },
        },
        data: { supersededAt: now },
      });
      await auditService.log(
        {
          actorId: access.userId,
          action: ScheduleAudit.PLANTATION_HARVESTED,
          entityType: PLANTATION_ENTITY,
          entityId: id,
          newValues: { farmerId: me.id, notDueSuperseded: notDue.count, harvestDate: harvestDay },
          client,
        },
        tx,
      );
    });
    return (await decoratePlantations([await plantationDto(id)], opts.baseUrl))[0]!;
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

  /** F6.3. `baseUrl` (the request's API base) signs attachment / photo / product image URLs; without it they are null. */
  async activity(me: OwnFarmer, id: string, baseUrl?: string) {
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
            select: { id: true, name: true, translations: true, imageKey: true },
          })
        : [],
      me.officerId
        ? prisma.officerProfile.findFirst({
            where: { id: me.officerId, deletedAt: null },
            select: { firstName: true, lastName: true, mobile: true },
          })
        : null,
    ]);
    const [attachments, showPhone] = await Promise.all([
      attachmentsOf(r.scheduleActivity.attachmentKey, baseUrl),
      getSetting<boolean>('schedule.showOfficerPhone'),
    ]);
    const productName = (x: (typeof products)[number]) =>
      (lang && (x.translations as Record<string, { name?: string } | undefined>)[lang]?.name) || x.name;
    const item = activityItem(r, lang, todayDay);
    const proof = photos.get(r.id) ?? [];
    const officerPhone = officer && showPhone !== false ? officer.mobile : null;
    return {
      ...item,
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
      photoKeys: proof,
      /** The SCT products linked to the activity (name in the farmer's language, English fallback). */
      products: products.map((x) => ({ id: x.id, name: productName(x) })),
      /**
       * The farmer's Officer, to call about the activity; null without one. mobile / phone are null when the setting
       * schedule.showOfficerPhone is off.
       */
      officer: officer ? { name: fullName(officer), mobile: officerPhone, phone: officerPhone } : null,
      // Doc names (Farmer App API F6.3), additive.
      titleI18n: r.scheduleActivity.title as Record<string, string>,
      instructionsI18n: r.scheduleActivity.instructions as Record<string, string>,
      attachments,
      linkedProducts: products.map((x) => ({ productId: x.id, name: productName(x), imageUrl: fileUrl(x.imageKey, baseUrl) })),
      completion:
        item.status === 'COMPLETED'
          ? {
              formData: r.formData ?? null,
              photos: proof.map((k) => ({ fileKey: k, url: fileUrl(k, baseUrl) })),
              note: r.note,
              completedAt: r.completedAt,
              completedLate: r.completedLate,
            }
          : null,
      missedOn: item.status === 'MISSED' ? (r.missedOn ? dayOf(r.missedOn) : addDays(dayOf(r.windowEndDate), 1)) : null,
    };
  },

  /**
   * F6.4: completes a PENDING activity (or a MISSED one when late submission is allowed). The server time is the
   * completion time and decides the early / window / late checks; submittedAtDevice (older app builds) is ignored
   * (SCT Q140: no offline completion).
   */
  async complete(access: AccessContext, me: OwnFarmer, id: string, input: CompleteInput, client: ClientInfo) {
    const todayDay = today();
    const r = await prisma.plantationActivity.findFirst({
      where: { id, farmerId: me.id, plantation: { deletedAt: null } },
      include: activityInclude,
    });
    if (!r) throw new NotFoundError('Activity');
    const block = await completionBlock(r, r.plantation.status, todayDay);
    if (block) throw new ConflictError(block);
    const fields = formFieldsOf(r.scheduleActivity.formFields);
    const formData = checkForm(fields, input.formData);
    const min = r.scheduleActivity.photoRequired ? 1 : 0;
    if (input.photoFileKeys.length < min)
      throw new ValidationError([{ field: 'body.photoFileKeys', message: `Add ${min}–${MAX_PHOTOS} photos` }], 'Check the completion form');
    const late = r.status === 'MISSED' || todayDay > dayOf(r.windowEndDate);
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
        const at = new Date();
        await filesService.attach(access, input.photoFileKeys, ['ACTIVITY_PROOF_PHOTO'], { type: ACTIVITY_FILE_REF, id }, tx);
        await tx.plantationActivity.update({
          where: { id },
          data: { status: 'COMPLETED', completedAt: at, completedLate: late, formData, note: input.note, submittedById: access.userId },
        });
        if (r.status === 'MISSED') await closeAlerts(tx, { activityId: id, type: 'MISSED_ACTIVITY' }, 'Completed late', null, at);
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
