import type { Prisma, ScheduleActivity } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { auditService } from '../../shared/audit/audit.service';
import { logger } from '../../utils/logger';
import { fullName } from '../farmers/farmers.shared';
import { afterCommitPushes } from '../notifications/notifications.engine';
import {
  addDays,
  closeAlerts,
  dateOf,
  dayOf,
  istDateOf,
  MAX_PAST_DAYS_WITHOUT_SCHEDULE,
  notifyFarmer,
  notifyOfficer,
  PERENNIAL_MAX_PAST_DAYS,
  ScheduleAudit,
  today,
} from './schedules.shared';

/**
 * The schedule engine (Farmer App M6/M11, Development Plan §2.11): generating a plantation's activities from
 * the crop's published schedule, the Late Registration / No Schedule alerts, and applying a newly published
 * version. Dates are IST calendar dates (server clock).
 *
 * Locking (one order everywhere, so concurrent writers serialise instead of deadlocking): the crop row first
 * (publish FOR UPDATE; registration, crop correction and the apply batches FOR SHARE), then the plantation row
 * (correction, harvest and the apply batches FOR NO KEY UPDATE; completion FOR SHARE), then its activity rows.
 */
type Tx = Prisma.TransactionClient;
type TemplateActivity = Pick<ScheduleActivity, 'id' | 'dayOffset' | 'completionWindow' | 'originId'>;
type Published = { id: string; version: number; activities: TemplateActivity[] };

/** The crop's PUBLISHED version with its activities, or null. */
export function publishedSchedule(tx: Tx, cropId: string) {
  return tx.cropSchedule.findFirst({
    where: { cropId, status: 'PUBLISHED' },
    include: { activities: { orderBy: [{ dayOffset: 'asc' }, { sortOrder: 'asc' }] } },
  });
}
/** Days from the plantation date to the last window end of a schedule. */
export const durationDays = (acts: Pick<ScheduleActivity, 'dayOffset' | 'completionWindow'>[]) =>
  acts.reduce((m, a) => Math.max(m, a.dayOffset + a.completionWindow), 0);
/** Identity of an activity across versions. */
export const originOf = (a: Pick<ScheduleActivity, 'id' | 'originId'>) => a.originId ?? a.id;

/**
 * How many days back a plantation date of this crop may be: the published schedule's duration (1,095 days
 * without one). Perennial crops (Crop Master) may be older: at least PERENNIAL_MAX_PAST_DAYS.
 */
export async function maxPastDays(db: Tx, cropId: string) {
  const [crop, published] = await Promise.all([
    db.crop.findUnique({ where: { id: cropId }, select: { isPerennial: true } }),
    publishedSchedule(db, cropId),
  ]);
  const days = published ? durationDays(published.activities) : MAX_PAST_DAYS_WITHOUT_SCHEDULE;
  return crop?.isPerennial ? Math.max(days, PERENNIAL_MAX_PAST_DAYS) : days;
}

/**
 * Takes the crop row FOR SHARE: a crop schedule publish (FOR UPDATE) waits for this transaction, and this one
 * waits for a publish in progress, so the published version read afterwards is the one the publish leaves.
 */
export async function lockCropShared(tx: Tx, cropId: string) {
  await tx.$queryRaw`SELECT id FROM sct_crops WHERE id = ${cropId}::uuid FOR SHARE`;
}

export interface Generated {
  created: number;
  missedBeforeRegistration: number;
  missed: number;
  dueToday: number;
  upcoming: number;
}

/**
 * Creates one row per template activity: due = plantation date + day offset, window end = due + completion
 * window. A window that ended before the registration date R → MISSED, missed before registration (missed on R);
 * one that ended after R but before today (a plantation that waited for its schedule) → MISSED; else PENDING.
 */
export async function createActivities(
  tx: Tx,
  p: { id: string; farmerId: string; plantationDate: string; registeredDay: string },
  acts: TemplateActivity[],
  todayDay = today(),
): Promise<Generated> {
  const out: Generated = { created: 0, missedBeforeRegistration: 0, missed: 0, dueToday: 0, upcoming: 0 };
  const rows: Prisma.PlantationActivityCreateManyInput[] = acts.map((a) => {
    const due = addDays(p.plantationDate, a.dayOffset);
    const end = addDays(due, a.completionWindow);
    const base = {
      plantationId: p.id,
      farmerId: p.farmerId,
      scheduleActivityId: a.id,
      dayOffset: a.dayOffset,
      dueDate: dateOf(due),
      windowEndDate: dateOf(end),
    };
    if (end < p.registeredDay) {
      out.missedBeforeRegistration++;
      return { ...base, status: 'MISSED', missedBeforeRegistration: true, missedOn: dateOf(p.registeredDay) };
    }
    if (end < todayDay) {
      out.missed++;
      return { ...base, status: 'MISSED', missedOn: dateOf(todayDay) };
    }
    if (due > todayDay) out.upcoming++;
    else out.dueToday++;
    return { ...base, status: 'PENDING' };
  });
  if (rows.length) await tx.plantationActivity.createMany({ data: rows });
  out.created = rows.length;
  return out;
}

async function context(tx: Tx, plantationId: string) {
  return tx.plantation.findUniqueOrThrow({
    where: { id: plantationId },
    include: {
      crop: { select: { name: true } },
      farmer: { select: { id: true, firstName: true, lastName: true, officerId: true, userId: true } },
    },
  });
}

/**
 * Recomputes the late-registration flag and count from the non-superseded rows missed before registration, and
 * keeps the LATE_REGISTRATION alert in step:
 * - an open alert gets the new count, or closes with `closeReason` when the count drops to 0 (its missedCount is
 *   then set to 0: nothing is missed before registration any more);
 * - without an open alert a new one is raised (Officer notified) only when there was none for the plantation, or
 *   more activities are missed before registration than the last alert recorded. So an alert the admin closed
 *   is never re-raised (or re-notified) by a recalculation that leaves the count as it was.
 * `fresh` (a newly generated schedule: registration, publish, crop correction) raises it whenever none is open.
 */
export async function syncLateRegistration(
  tx: Tx,
  plantationId: string,
  closeReason: string,
  actorId: string | null,
  opts: { fresh?: boolean } = {},
) {
  const count = await tx.plantationActivity.count({ where: { plantationId, supersededAt: null, missedBeforeRegistration: true } });
  const p = await context(tx, plantationId);
  await tx.plantation.update({ where: { id: plantationId }, data: { isLateRegistration: count > 0, missedBeforeRegistration: count } });
  const open = await tx.scheduleAlert.findFirst({ where: { plantationId, type: 'LATE_REGISTRATION', status: { not: 'CLOSED' } } });
  if (!count) {
    if (!open) return { count, closed: 0, created: 0 };
    const closed = await closeAlerts(tx, { id: open.id }, closeReason, actorId);
    await tx.scheduleAlert.update({ where: { id: open.id }, data: { missedCount: 0 } });
    return { count, closed, created: 0 };
  }
  if (open) {
    if (open.missedCount !== count) await tx.scheduleAlert.update({ where: { id: open.id }, data: { missedCount: count } });
    return { count, closed: 0, created: 0 };
  }
  if (!opts.fresh) {
    const last = await tx.scheduleAlert.findFirst({
      where: { plantationId, type: 'LATE_REGISTRATION' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    if (last && count <= last.missedCount) return { count, closed: 0, created: 0 };
  }
  await tx.scheduleAlert.create({ data: { type: 'LATE_REGISTRATION', farmerId: p.farmerId, plantationId, missedCount: count } });
  await notifyOfficer(tx, p.farmer, 'LATE_REGISTRATION_OFFICER', {
    farmerName: fullName(p.farmer),
    crop: p.crop.name,
    count: String(count),
  });
  return { count, closed: 0, created: 1 };
}

/**
 * Gives a plantation the schedule of its crop as at registration: the published version's activities (R = the
 * IST registration date), the late-registration flag and alert. Without a published version: schedule_id null
 * and an open NO_SCHEDULE alert. Farmer notifications are left to the caller. `published` (already loaded by the
 * caller, for the plantation's crop) saves reading it again. Callers hold the crop row (lockCropShared or the
 * publish lock), so the version read here cannot change before the commit.
 */
export async function assignSchedule(
  tx: Tx,
  plantationId: string,
  actorId: string | null,
  todayDay = today(),
  published?: Published | null,
) {
  const p = await context(tx, plantationId);
  const schedule = published !== undefined ? published : await publishedSchedule(tx, p.cropId);
  if (!schedule) {
    await tx.plantation.update({
      where: { id: plantationId },
      data: { scheduleId: null, isLateRegistration: false, missedBeforeRegistration: 0 },
    });
    const open = await tx.scheduleAlert.findFirst({ where: { plantationId, type: 'NO_SCHEDULE', status: { not: 'CLOSED' } } });
    if (!open) await tx.scheduleAlert.create({ data: { type: 'NO_SCHEDULE', farmerId: p.farmerId, plantationId, missedCount: 0 } });
    return { schedule: null, generated: { created: 0, missedBeforeRegistration: 0, missed: 0, dueToday: 0, upcoming: 0 } as Generated };
  }
  await tx.plantation.update({ where: { id: plantationId }, data: { scheduleId: schedule.id } });
  const generated = await createActivities(
    tx,
    { id: p.id, farmerId: p.farmerId, plantationDate: dayOf(p.plantationDate), registeredDay: istDateOf(p.registeredAt) },
    schedule.activities,
    todayDay,
  );
  await syncLateRegistration(tx, plantationId, 'Schedule recalculated', actorId, { fresh: true });
  return { schedule: { id: schedule.id, version: schedule.version }, generated };
}

// ── Applying a published version ────────────────────────────────────────────
/** Plantations handled per transaction when a version is applied (each batch commits on its own). */
export const APPLY_BATCH_SIZE = 100;

export interface ApplyCounts {
  attached: number;
  moved: number;
  generated: number;
  supersededPending: number;
  alertsClosed: number;
  /** Set when a batch failed: the rest is applied by the jobs tick (applyPendingSchedules). */
  incomplete?: boolean;
}
const noCounts = (): ApplyCounts => ({ attached: 0, moved: 0, generated: 0, supersededPending: 0, alertsClosed: 0 });

type ApplySchedule = Published & { cropId: string; crop: { name: string }; applyToExisting: boolean | null };

/** One plantation, under its row lock; skipped when it no longer needs this version. */
async function applyToPlantation(tx: Tx, schedule: ApplySchedule, id: string, actorId: string | null, c: ApplyCounts, todayDay: string) {
  await tx.$queryRaw`SELECT id FROM sct_plantations WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
  const p = await tx.plantation.findUnique({ where: { id }, include: { farmer: { select: { deletedAt: true } } } });
  if (!p || p.status !== 'ACTIVE' || p.deletedAt || p.farmer.deletedAt || p.cropId !== schedule.cropId || p.scheduleId === schedule.id)
    return;
  if (!p.scheduleId) {
    // (1) Waiting for a schedule: generated as at registration; the No Schedule alert closes.
    c.alertsClosed += await closeAlerts(tx, { plantationId: id, type: 'NO_SCHEDULE' }, 'Schedule published', actorId);
    const r = await assignSchedule(tx, id, actorId, todayDay, schedule);
    c.attached++;
    c.generated += r.generated.created;
    await notifyFarmer(tx, p.farmerId, 'SCHEDULE_CREATED', { crop: schedule.crop.name, count: String(r.generated.created) }, id);
    return;
  }
  if (schedule.applyToExisting !== true) return;
  // (2) On an older version: PENDING rows whose window is still open are superseded (kept as history with their
  // remarks and alerts); COMPLETED and MISSED rows stay, and so do PENDING rows whose window already ended (the
  // Missed job marks them). The new version's activities not among the kept rows (by origin) whose window has not
  // ended are created PENDING.
  const now = new Date();
  const rows = await tx.plantationActivity.findMany({
    where: { plantationId: id, supersededAt: null },
    select: { id: true, status: true, windowEndDate: true, scheduleActivity: { select: { id: true, originId: true } } },
  });
  const replaced = rows.filter((r) => r.status === 'PENDING' && dayOf(r.windowEndDate) >= todayDay).map((r) => r.id);
  if (replaced.length) {
    const n = await tx.plantationActivity.updateMany({
      where: { id: { in: replaced }, status: 'PENDING', supersededAt: null },
      data: { supersededAt: now },
    });
    if (n.count !== replaced.length) throw new Error(`Plantation ${id} changed while version ${schedule.id} was applied`);
    c.alertsClosed += await closeAlerts(tx, { activityId: { in: replaced } }, 'Schedule version applied', actorId, now);
  }
  const replacedSet = new Set(replaced);
  const kept = new Set(rows.filter((r) => !replacedSet.has(r.id)).map((r) => originOf(r.scheduleActivity)));
  const plantationDate = dayOf(p.plantationDate);
  const fresh = schedule.activities.filter(
    (a) => !kept.has(originOf(a)) && addDays(addDays(plantationDate, a.dayOffset), a.completionWindow) >= todayDay,
  );
  const g = await createActivities(
    tx,
    { id, farmerId: p.farmerId, plantationDate, registeredDay: istDateOf(p.registeredAt) },
    fresh,
    todayDay,
  );
  await tx.plantation.update({ where: { id }, data: { scheduleId: schedule.id } });
  c.moved++;
  c.generated += g.created;
  c.supersededPending += replaced.length;
  await notifyFarmer(tx, p.farmerId, 'SCHEDULE_UPDATED', { crop: schedule.crop.name }, id);
}

/**
 * Applies a PUBLISHED version to its crop's plantations, after the publish committed: (1) ACTIVE plantations
 * without a schedule get it as at registration (their NO_SCHEDULE alerts close); (2) when the version was
 * published with applyToExisting, ACTIVE plantations on an older version move to it (see applyToPlantation).
 * Plantations of deleted farmers are skipped.
 *
 * Scale: the plantations are handled in batches of APPLY_BATCH_SIZE, each in its own transaction (crop row FOR
 * SHARE, the version re-checked as still PUBLISHED, each plantation locked and re-checked), so a crop with many
 * thousands of plantations never runs into the transaction timeout. In-app notifications are stored with each
 * batch; pushes are sent after its commit. A batch that fails is logged and the rest is left to the jobs tick
 * (applyPendingSchedules), which finds the plantations that still need the version.
 */
export async function applyPublishedSchedule(scheduleId: string, actorId: string | null): Promise<ApplyCounts> {
  const counts = noCounts();
  const s = await prisma.cropSchedule.findUnique({
    where: { id: scheduleId },
    include: { crop: { select: { name: true } }, activities: { orderBy: [{ dayOffset: 'asc' }, { sortOrder: 'asc' }] } },
  });
  if (!s || s.status !== 'PUBLISHED') return counts;
  const schedule: ApplySchedule = s;
  const moveOlder = s.applyToExisting === true;
  let after: string | undefined;
  for (;;) {
    const batch = await prisma.plantation.findMany({
      where: {
        cropId: s.cropId,
        status: 'ACTIVE',
        deletedAt: null,
        farmer: { deletedAt: null },
        OR: [{ scheduleId: null }, ...(moveOlder ? [{ scheduleId: { not: null }, NOT: { scheduleId: s.id } }] : [])],
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: 'asc' },
      take: APPLY_BATCH_SIZE,
      select: { id: true },
    });
    if (!batch.length) break;
    after = batch[batch.length - 1]!.id;
    const todayDay = today();
    let done: ApplyCounts | null;
    try {
      done = await afterCommitPushes(() =>
        prisma.$transaction(
          async (tx) => {
            await lockCropShared(tx, s.cropId);
            const cur = await tx.cropSchedule.findUnique({ where: { id: s.id }, select: { status: true } });
            if (cur?.status !== 'PUBLISHED') return null; // a newer version took over
            const c = noCounts();
            for (const { id } of batch) await applyToPlantation(tx, schedule, id, actorId, c, todayDay);
            return c;
          },
          { timeout: 60_000 },
        ),
      );
    } catch (err) {
      logger.error({ err, scheduleId }, 'Applying a published crop schedule failed; the jobs tick finishes it');
      counts.incomplete = true;
      break;
    }
    if (!done) break;
    for (const k of ['attached', 'moved', 'generated', 'supersededPending', 'alertsClosed'] as const) counts[k] += done[k];
  }
  return counts;
}

/**
 * Jobs tick: finishes applying PUBLISHED versions to plantations that still need them (a publish interrupted
 * after its commit, a farmer restored after a publish). Audited as PLANTATION_SCHEDULE_APPLIED (no actor).
 */
export async function applyPendingSchedules(maxSchedules = 20) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT s.id::text AS id
      FROM sct_crop_schedules s
      JOIN sct_plantations p ON p.crop_id = s.crop_id
      JOIN sct_farmer_profiles f ON f.id = p.farmer_id
     WHERE s.status = 'PUBLISHED' AND p.status = 'ACTIVE' AND p.deleted_at IS NULL AND f.deleted_at IS NULL
       AND (p.schedule_id IS NULL OR (s.apply_to_existing IS TRUE AND p.schedule_id <> s.id))
     LIMIT ${maxSchedules}`;
  let applied = 0;
  for (const { id } of rows) {
    const counts = await applyPublishedSchedule(id, null);
    if (!counts.attached && !counts.moved) continue;
    applied += counts.attached + counts.moved;
    await auditService.log({
      actorId: null,
      action: ScheduleAudit.PLANTATION_SCHEDULE_APPLIED,
      entityType: 'crop_schedule',
      entityId: id,
      newValues: { ...counts, catchUp: true },
    });
  }
  return { schedules: rows.length, plantations: applied };
}
