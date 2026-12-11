import { prisma } from '../../database/prisma';
import { istNow, once } from '../../jobs/dailyJobs';
import { logger } from '../../utils/logger';
import { getSetting } from '../settings/settings.service';
import { addDays } from './field.shared';

/**
 * Field-ops jobs (step 18b), run by the SCT jobs tick after the task jobs, once per IST day after 00:15 IST. Each
 * part is one set-based UPDATE (idempotent) and runs on its own; no notifications.
 */
const START_HHMM = '00:15';

/** Farmer visit requests still SCHEDULED after visit date + visits.notCompletedGraceDays → NOT_COMPLETED. */
export async function markFarmerVisitsNotCompleted(now = new Date()) {
  const { date } = istNow(now);
  const grace = await getSetting<number>('visits.notCompletedGraceDays');
  const lastDue = addDays(date, -grace - 1);
  return prisma.$executeRaw`
    UPDATE sct_farm_visit_requests SET status = 'NOT_COMPLETED', not_completed_at = ${now}, updated_at = now()
     WHERE status = 'SCHEDULED' AND visit_date <= ${lastDue}::date`;
}

/** Assigned visits still ASSIGNED after due date + officer.assignedVisitGraceDays → NOT_COMPLETED. */
export async function markAssignedVisitsNotCompleted(now = new Date()) {
  const { date } = istNow(now);
  const grace = await getSetting<number>('officer.assignedVisitGraceDays');
  const lastDue = addDays(date, -grace - 1);
  return prisma.$executeRaw`
    UPDATE sct_assigned_visits SET status = 'NOT_COMPLETED', not_completed_at = ${now}, updated_at = now()
     WHERE status = 'ASSIGNED' AND due_date <= ${lastDue}::date`;
}

export async function runFieldOpsJobs(now = new Date()) {
  const { date, hhmm } = istNow(now);
  if (hhmm < START_HHMM) return;
  const parts: [string, string, () => Promise<unknown>][] = [
    ['farmer-visits', 'Farmer visit not completed', () => markFarmerVisitsNotCompleted(now)],
    ['assigned-visits', 'Assigned visit not completed', () => markAssignedVisitsNotCompleted(now)],
  ];
  for (const [part, name, run] of parts) {
    try {
      await once(`field-ops:${part}:${date}`, run, { retryOnError: true });
    } catch (err) {
      logger.error({ err }, `${name} job failed`);
    }
  }
}
