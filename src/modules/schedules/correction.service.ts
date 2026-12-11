import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { afterCommitPushes } from '../notifications/notifications.engine';
import { assignSchedule, lockCropShared, maxPastDays, syncLateRegistration } from './schedules.engine';
import {
  addDays,
  closeAlerts,
  dateOf,
  dayOf,
  istDateOf,
  MAX_FUTURE_DAYS,
  notifyFarmer,
  PLANTATION_ENTITY,
  plantationDto,
  ScheduleAudit,
  today,
} from './schedules.shared';
import type { CorrectionInput } from './schedules.validator';

/**
 * Plantation date / crop correction (Admin Panel §6.1 "Approve plantation date/crop correction", ADM:569):
 * the admin enters and approves it in one step; the schedule is recalculated.
 * - The plantation date may be at most 30 days ahead and, like at registration, no older than the (new) crop's
 *   schedule duration (1,095 days without a schedule; perennial crops at least 1,095 days).
 * - Date only: COMPLETED rows stay; every other row gets its dates from the new plantation date and its status
 *   again from today (window ended → MISSED, missed before registration when it ended before the registration
 *   date; otherwise PENDING). Missed Activity alerts of rows that are pending again, or that are now missed
 *   before registration, close; the late flag, count and Late Registration alert are recomputed (an alert the
 *   admin closed is raised again only when more activities are now missed before registration).
 * - Crop change: the current rows are superseded (kept as history, their open alerts close) and the new crop's
 *   schedule is generated as at registration.
 */
const sameVariety = (
  a: { varietyId: string | null; varietyText: string | null },
  b: { varietyId: string | null; varietyText: string | null },
) => a.varietyId === b.varietyId && (a.varietyText ?? '').toUpperCase() === (b.varietyText ?? '').toUpperCase();

export async function correctPlantation(access: AccessContext, id: string, input: CorrectionInput, client: ClientInfo) {
  const p = await prisma.plantation.findUnique({
    where: { id },
    include: { farmer: { select: { id: true, createdById: true, deletedAt: true, userId: true } }, crop: { select: { name: true } } },
  });
  if (!p || p.deletedAt || p.farmer.deletedAt) throw new NotFoundError('Plantation');
  assertOwnership(access, 'schedule_monitoring:approve', p.farmer.createdById);
  if (p.status !== 'ACTIVE') throw new ConflictError('Only an active plantation can be corrected');

  const todayDay = today();
  const oldDate = dayOf(p.plantationDate);
  const newDate = input.plantationDate ?? oldDate;
  if (newDate > addDays(todayDay, MAX_FUTURE_DAYS))
    throw new ValidationError([
      { field: 'body.plantationDate', message: `The plantation date can be at most ${MAX_FUTURE_DAYS} days ahead` },
    ]);
  const newCropId = input.cropId ?? p.cropId;
  const cropChanged = newCropId !== p.cropId;
  const crop = await prisma.crop.findUnique({ where: { id: newCropId }, select: { id: true, name: true, isActive: true } });
  if (!crop || (cropChanged && !crop.isActive)) throw new ValidationError([{ field: 'body.cropId', message: 'Choose an active crop' }]);
  if (newDate !== oldDate || cropChanged) {
    const maxPast = await maxPastDays(prisma, newCropId);
    if (newDate < addDays(todayDay, -maxPast))
      throw new ValidationError([
        { field: 'body.plantationDate', message: `The plantation date can be at most ${maxPast} days ago for this crop` },
      ]);
  }

  let variety = { varietyId: p.varietyId, varietyText: p.varietyText };
  if (input.varietyId) variety = { varietyId: input.varietyId, varietyText: null };
  else if (input.varietyText) variety = { varietyId: null, varietyText: input.varietyText };
  else if (input.varietyId === null || input.varietyText === null || cropChanged) variety = { varietyId: null, varietyText: null };
  if (variety.varietyId && variety.varietyId !== p.varietyId) {
    const v = await prisma.cropVariety.findUnique({ where: { id: variety.varietyId }, select: { cropId: true, isActive: true } });
    if (!v || v.cropId !== newCropId || !v.isActive)
      throw new ValidationError([{ field: 'body.varietyId', message: `Choose an active variety of ${crop.name}` }]);
  } else if (variety.varietyId && cropChanged) {
    throw new ValidationError([{ field: 'body.varietyId', message: `Choose an active variety of ${crop.name}` }]);
  }
  const dateChanged = newDate !== oldDate;
  const varietyChanged = !sameVariety(variety, p);
  if (!dateChanged && !cropChanged && !varietyChanged) throw new BadRequestError('Nothing to correct: the values are the same as now');

  if (cropChanged || varietyChanged) {
    const others = await prisma.plantation.findMany({
      where: { farmId: p.farmId, cropId: newCropId, seasonId: p.seasonId, status: 'ACTIVE', deletedAt: null, NOT: { id } },
      select: { varietyId: true, varietyText: true },
    });
    if (others.some((o) => sameVariety(o, variety)))
      throw new ConflictError('This farm already has an active plantation of this crop and variety in this season');
  }

  const result = await afterCommitPushes(() =>
    prisma.$transaction(
      async (tx) => {
        // Plantation first, then (crop change) the new crop, then the activity rows: the order every writer uses.
        await tx.$queryRaw`SELECT id FROM sct_plantations WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
        const cur = await tx.plantation.findUniqueOrThrow({ where: { id } });
        if (cur.deletedAt) throw new NotFoundError('Plantation');
        if (input.expectedUpdatedAt && cur.updatedAt.getTime() !== new Date(input.expectedUpdatedAt).getTime())
          throw new ConflictError('This plantation changed since you opened it. Reload it and check the changes first.');
        if (cur.updatedAt.getTime() !== p.updatedAt.getTime() || cur.status !== 'ACTIVE')
          throw new ConflictError('This plantation changed while the correction ran. Reload it and try again.');
        await tx.plantation.update({
          where: { id },
          data: { plantationDate: dateOf(newDate), cropId: newCropId, ...variety, updatedById: access.userId },
        });
        const counts = { moved: 0, generated: 0, superseded: 0, alertsClosed: 0 };
        const now = new Date();
        if (cropChanged) {
          await lockCropShared(tx, newCropId);
          const rows = await tx.plantationActivity.findMany({ where: { plantationId: id, supersededAt: null }, select: { id: true } });
          const ids = rows.map((r) => r.id);
          if (ids.length) await tx.plantationActivity.updateMany({ where: { id: { in: ids } }, data: { supersededAt: now } });
          counts.superseded = ids.length;
          counts.alertsClosed += await closeAlerts(tx, { activityId: { in: ids } }, 'Crop corrected', access.userId, now);
          counts.alertsClosed += await closeAlerts(
            tx,
            { plantationId: id, type: { in: ['LATE_REGISTRATION', 'NO_SCHEDULE'] } },
            'Crop corrected',
            access.userId,
            now,
          );
          const r = await assignSchedule(tx, id, access.userId, todayDay);
          counts.generated = r.generated.created;
        } else if (dateChanged) {
          const registeredDay = istDateOf(cur.registeredAt);
          const rows = await tx.plantationActivity.findMany({
            where: { plantationId: id, supersededAt: null, status: { not: 'COMPLETED' } },
          });
          const reopened: string[] = [];
          const nowBefore: string[] = [];
          for (const r of rows) {
            const window = Math.round((r.windowEndDate.getTime() - r.dueDate.getTime()) / 86_400_000);
            const due = addDays(newDate, r.dayOffset);
            const end = addDays(due, window);
            if (due !== dayOf(r.dueDate)) counts.moved++;
            let data;
            if (end < todayDay) {
              const before = end < registeredDay;
              if (before && !r.missedBeforeRegistration) nowBefore.push(r.id);
              const missedOn = before ? registeredDay : r.status === 'MISSED' && r.missedOn ? dayOf(r.missedOn) : todayDay;
              data = { status: 'MISSED' as const, missedBeforeRegistration: before, missedOn: dateOf(missedOn) };
            } else {
              if (r.status === 'MISSED') reopened.push(r.id);
              data = { status: 'PENDING' as const, missedBeforeRegistration: false, missedOn: null };
            }
            // Status guard: a row completed meanwhile is never overwritten (completion locks the plantation first).
            const n = await tx.plantationActivity.updateMany({
              where: { id: r.id, status: r.status, supersededAt: null },
              data: { ...data, dueDate: dateOf(due), windowEndDate: dateOf(end) },
            });
            if (n.count !== 1) throw new ConflictError('An activity of this plantation changed meanwhile. Reload it and try again.');
          }
          // Rows pending again, and rows now missed before registration (counted by the Late Registration alert),
          // no longer have a Missed Activity alert.
          const closeIds = [...reopened, ...nowBefore];
          if (closeIds.length)
            counts.alertsClosed += await closeAlerts(
              tx,
              { activityId: { in: closeIds }, type: 'MISSED_ACTIVITY' },
              'Plantation corrected',
              access.userId,
              now,
            );
          counts.alertsClosed += (await syncLateRegistration(tx, id, 'Plantation corrected', access.userId)).closed;
        }
        await auditService.log(
          {
            actorId: access.userId,
            action: ScheduleAudit.PLANTATION_CORRECTED,
            entityType: PLANTATION_ENTITY,
            entityId: id,
            oldValues: { plantationDate: oldDate, cropId: p.cropId, crop: p.crop.name, varietyId: p.varietyId, varietyText: p.varietyText },
            newValues: {
              farmerId: p.farmerId,
              plantationDate: newDate,
              cropId: newCropId,
              crop: crop.name,
              ...variety,
              reason: input.reason,
              ...counts,
            },
            client,
          },
          tx,
        );
        await notifyFarmer(tx, p.farmerId, 'SCHEDULE_UPDATED', { crop: crop.name }, id);
        return counts;
      },
      { timeout: 60_000 },
    ),
  );
  return { plantation: await plantationDto(id), ...result };
}
