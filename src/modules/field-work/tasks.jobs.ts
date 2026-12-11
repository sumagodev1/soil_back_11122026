import { prisma } from '../../database/prisma';
import { istNow, once } from '../../jobs/dailyJobs';
import { logger } from '../../utils/logger';
import { getSetting } from '../settings/settings.service';
import { recipients } from '../support/support.recipients';
import { fullName, istText, notifyCopies, notifyEach, notifyOfficerTasks } from './field.shared';

/**
 * Task jobs (step 18a), run by the SCT jobs tick after the support jobs. Each part runs on its own: a failure is
 * logged and never stops the others. Rows are taken in batches of 500 (`FOR UPDATE SKIP LOCKED`, at most 20 batches
 * per tick), so a row being edited right now is simply picked up on a later tick.
 */
const BATCH = 500;
const MAX_BATCHES = 20;

/** Repeats `step` (one transaction per batch) until it handles fewer than a full batch. Returns the total. */
async function batches(step: () => Promise<number>) {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const n = await step();
    total += n;
    if (n < BATCH) break;
  }
  return total;
}

/** PENDING copies past their due time → OVERDUE; each distributor is told. */
export function markDistributorTasksOverdue(now = new Date()) {
  return batches(() =>
    prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM sct_distributor_tasks
           WHERE status = 'PENDING' AND due_at < ${now}
           ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`;
        if (!rows.length) return 0;
        const ids = rows.map((r) => r.id);
        await tx.distributorTask.updateMany({ where: { id: { in: ids } }, data: { status: 'OVERDUE', overdueAt: now } });
        const copies = await tx.distributorTask.findMany({
          where: { id: { in: ids } },
          select: { id: true, distributorId: true, title: true, dueAt: true },
        });
        await notifyCopies(tx, 'DISTRIBUTOR_TASK_OVERDUE', copies);
        return rows.length;
      },
      { timeout: 120_000 },
    ),
  );
}

/**
 * Open officer tasks past their end time that are not yet late → OVERDUE, late (event OVERDUE by the system). The
 * officer is told, and the administrators who can list and open the officer's tasks (and every Super Admin).
 */
export function markOfficerTasksOverdue(now = new Date()) {
  return batches(() =>
    prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM sct_officer_tasks
           WHERE status IN ('PENDING', 'IN_PROGRESS') AND end_at < ${now} AND NOT is_late
           ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`;
        if (!rows.length) return 0;
        const ids = rows.map((r) => r.id);
        await tx.officerTask.updateMany({ where: { id: { in: ids } }, data: { status: 'OVERDUE', isLate: true } });
        await tx.officerTaskEvent.createMany({
          data: ids.map((taskId) => ({ taskId, event: 'OVERDUE', status: 'OVERDUE' as const, actorKind: 'SYSTEM' as const, at: now })),
        });
        const tasks = await tx.officerTask.findMany({
          where: { id: { in: ids } },
          select: {
            id: true,
            officerId: true,
            title: true,
            endAt: true,
            officer: { select: { firstName: true, lastName: true, createdById: true } },
          },
        });
        await notifyOfficerTasks(tx, 'OFFICER_TASK_OVERDUE', tasks);
        // Admin alert: recipients depend on who created the officer (OWN scope).
        const byOwner = new Map<string | null, typeof tasks>();
        for (const t of tasks) {
          const k = t.officer.createdById;
          byOwner.set(k, [...(byOwner.get(k) ?? []), t]);
        }
        const items = [];
        for (const [ownerId, list] of byOwner) {
          const admins = await recipients(['officer_tasks:list', 'officer_tasks:view'], tx, { ownerId });
          for (const t of list)
            for (const userId of admins)
              items.push({
                userId,
                vars: { officerName: fullName(t.officer), title: t.title, endAt: istText(t.endAt) },
                deepLink: { screen: 'OFFICER_TASK', params: { taskId: t.id } },
              });
        }
        await notifyEach(tx, 'OFFICER_TASK_OVERDUE_ADMIN', items);
        return rows.length;
      },
      { timeout: 120_000 },
    ),
  );
}

/** Open officer tasks within `officer.taskReminderMinutes` of their end → OFFICER_TASK_DUE_SOON, once per end time. */
export async function sendOfficerEndReminders(now = new Date()) {
  const minutes = await getSetting<number>('officer.taskReminderMinutes');
  const horizon = new Date(now.getTime() + minutes * 60_000);
  return batches(() =>
    prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM sct_officer_tasks
           WHERE status IN ('PENDING', 'IN_PROGRESS') AND reminder_sent_at IS NULL AND end_at > ${now} AND end_at <= ${horizon}
           ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`;
        if (!rows.length) return 0;
        const ids = rows.map((r) => r.id);
        // Not an edit: updated_at (the edit form's version) stays.
        await tx.$executeRaw`UPDATE sct_officer_tasks SET reminder_sent_at = ${now} WHERE id = ANY(${ids}::uuid[])`;
        const tasks = await tx.officerTask.findMany({
          where: { id: { in: ids } },
          select: { id: true, officerId: true, title: true, endAt: true },
        });
        await notifyOfficerTasks(tx, 'OFFICER_TASK_DUE_SOON', tasks);
        return rows.length;
      },
      { timeout: 120_000 },
    ),
  );
}

/** PENDING copies due today (IST) → DISTRIBUTOR_TASK_DUE_TODAY, at most once per copy per day. */
export function sendDistributorDueReminders(now = new Date()) {
  const { date } = istNow(now);
  return batches(() =>
    prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM sct_distributor_tasks
           WHERE status = 'PENDING' AND (due_at AT TIME ZONE 'Asia/Kolkata')::date = ${date}::date
             AND due_reminder_on IS DISTINCT FROM ${date}::date
           ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`;
        if (!rows.length) return 0;
        const ids = rows.map((r) => r.id);
        // Not an edit of the copy: updated_at stays.
        await tx.$executeRaw`UPDATE sct_distributor_tasks SET due_reminder_on = ${date}::date WHERE id = ANY(${ids}::uuid[])`;
        const copies = await tx.distributorTask.findMany({
          where: { id: { in: ids } },
          select: { id: true, distributorId: true, title: true, dueAt: true },
        });
        await notifyCopies(tx, 'DISTRIBUTOR_TASK_DUE_TODAY', copies);
        return rows.length;
      },
      { timeout: 120_000 },
    ),
  );
}

export async function runTaskJobs(now = new Date()) {
  const parts: [string, () => Promise<unknown>][] = [
    ['Distributor task overdue', () => markDistributorTasksOverdue(now)],
    ['Officer task overdue', () => markOfficerTasksOverdue(now)],
    ['Officer task end reminder', () => sendOfficerEndReminders(now)],
    [
      'Distributor task due-date reminder',
      async () => {
        const { date, hhmm } = istNow(now);
        if (hhmm >= (await getSetting<string>('distributorTasks.dueReminderTime')))
          await once(`distributor-task-due:${date}`, () => sendDistributorDueReminders(now), { retryOnError: true });
      },
    ],
  ];
  for (const [name, run] of parts) {
    try {
      await run();
    } catch (err) {
      logger.error({ err }, `${name} job failed`);
    }
  }
}
