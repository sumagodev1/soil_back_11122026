import { prisma } from '../../database/prisma';
import { istNow, once } from '../../jobs/dailyJobs';
import { logger } from '../../utils/logger';
import { notify } from '../notifications/notifications.engine';
import { getSetting } from '../settings/settings.service';
import { applyPendingSchedules } from './schedules.engine';
import { addDays, dateOf, dayOf, displayDay, en, notifyOfficer } from './schedules.shared';

/**
 * Daily schedule jobs (Farmer App M11), run by the SCT jobs tick with the server clock (IST dates):
 * - Missed marking on the first tick of each IST day: PENDING activities of ACTIVE plantations whose window
 *   ended before today become MISSED with a Missed Activity alert (one transaction), then the farmer's Officer
 *   is told. A failed run gives its day key back, so the next tick retries it;
 * - reminders once a day at Settings → Crop schedule reminder time, after the Missed marking: activities due
 *   tomorrow and due today, to farmers who can use the app. One failed notification never stops the others;
 * - every tick: published versions still to be applied to some plantations are finished (applyPendingSchedules).
 * All take `now` so tests can run them for any day.
 */
const ID_CHUNK = 5000;

export async function markMissedActivities(now = new Date()) {
  const { date } = istNow(now);
  // The status change and the alerts commit together: no MISSED row is ever left without its alert. An activity
  // that already has an open alert keeps it; one whose earlier alert was closed (a date correction reopened it)
  // gets a new one (partial unique index on open Missed Activity alerts).
  const { ids, alerts } = await prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<{ id: string; farmer_id: string; plantation_id: string }[]>`
        UPDATE sct_plantation_activities a
           SET status = 'MISSED', missed_on = ${date}::date, updated_at = now()
          FROM sct_plantations p, sct_farmer_profiles f
         WHERE a.plantation_id = p.id AND p.farmer_id = f.id
           AND a.status = 'PENDING' AND a.superseded_at IS NULL AND a.window_end_date < ${date}::date
           AND p.status = 'ACTIVE' AND p.deleted_at IS NULL AND f.deleted_at IS NULL
        RETURNING a.id::text AS id, a.farmer_id::text AS farmer_id, a.plantation_id::text AS plantation_id`;
      let created = 0;
      for (let i = 0; i < rows.length; i += ID_CHUNK) {
        const r = await tx.scheduleAlert.createMany({
          data: rows.slice(i, i + ID_CHUNK).map((x) => ({
            type: 'MISSED_ACTIVITY' as const,
            farmerId: x.farmer_id,
            plantationId: x.plantation_id,
            activityId: x.id,
            missedCount: 1,
          })),
          skipDuplicates: true,
        });
        created += r.count;
      }
      return { ids: rows.map((r) => r.id), alerts: created };
    },
    { timeout: 120_000 },
  );
  if (!ids.length) return { missed: 0, alerts: 0, notified: 0 };
  // After the commit: tell each farmer's Officer. One failure is logged and never stops the rest.
  let notified = 0;
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const missed = await prisma.plantationActivity.findMany({
      where: { id: { in: ids.slice(i, i + ID_CHUNK) } },
      include: {
        scheduleActivity: { select: { title: true } },
        plantation: { select: { crop: { select: { name: true } } } },
        farmer: { select: { id: true, firstName: true, lastName: true, officerId: true } },
      },
      orderBy: [{ farmerId: 'asc' }, { dueDate: 'asc' }],
    });
    for (const a of missed) {
      try {
        notified += await notifyOfficer(prisma, a.farmer, 'ACTIVITY_MISSED_OFFICER', {
          farmerName: [a.farmer.firstName, a.farmer.lastName].filter(Boolean).join(' '),
          activity: en(a.scheduleActivity.title),
          crop: a.plantation.crop.name,
          date: displayDay(dayOf(a.dueDate)),
        });
      } catch (err) {
        logger.error({ err, activityId: a.id }, 'Missed activity notification failed');
      }
    }
  }
  return { missed: ids.length, alerts, notified };
}

export async function sendScheduleReminders(now = new Date()) {
  const { date } = istNow(now);
  const tomorrow = addDays(date, 1);
  const rows = await prisma.plantationActivity.findMany({
    where: {
      status: 'PENDING',
      supersededAt: null,
      dueDate: { in: [dateOf(date), dateOf(tomorrow)] },
      plantation: { status: 'ACTIVE', deletedAt: null },
      farmer: { deletedAt: null, status: 'ACTIVE', loginEnabled: true, userId: { not: null } },
    },
    include: {
      scheduleActivity: { select: { title: true } },
      plantation: { select: { crop: { select: { name: true } } } },
      farmer: { select: { userId: true } },
    },
    orderBy: [{ farmerId: 'asc' }, { dueDate: 'asc' }],
  });
  // Only farmers whose user can sign in (active, not deleted).
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.farmer.userId!))] }, isActive: true, deletedAt: null },
    select: { id: true },
  });
  const reachable = new Set(users.map((u) => u.id));
  let tomorrowSent = 0;
  let todaySent = 0;
  let failed = 0;
  for (const a of rows) {
    const userId = a.farmer.userId!;
    if (!reachable.has(userId)) continue;
    const due = dayOf(a.dueDate);
    const vars = { activity: en(a.scheduleActivity.title), crop: a.plantation.crop.name, date: displayDay(due) };
    const deepLink = { screen: 'ACTIVITY_DETAILS', params: { activityId: a.id } };
    try {
      if (due === tomorrow) tomorrowSent += await notify({ template: 'ACTIVITY_REMINDER_TOMORROW', userIds: [userId], vars, deepLink });
      else todaySent += await notify({ template: 'ACTIVITY_DUE_TODAY', userIds: [userId], vars, deepLink });
    } catch (err) {
      failed++;
      logger.error({ err, activityId: a.id }, 'Schedule reminder failed');
    }
  }
  return { tomorrow: tomorrowSent, today: todaySent, ...(failed ? { failed } : {}) };
}

/**
 * Called from runJobsTick: Missed marking once per IST day (retried on failure: it is one transaction), then
 * reminders once at/after the reminder time (not retried: a retry could repeat reminders already sent), then
 * the catch-up of published versions not yet applied everywhere.
 */
export async function runScheduleJobs(now = new Date()) {
  const { date, hhmm } = istNow(now);
  // A failing Missed run is retried on the next tick; it must not stop reminders and the catch-up meanwhile.
  let missed = false;
  try {
    missed = await once(`schedule-missed:${date}`, () => markMissedActivities(now), { retryOnError: true });
  } catch (err) {
    logger.error({ err }, 'Marking missed activities failed; retried on the next tick');
  }
  const reminders =
    hhmm >= (await getSetting<string>('schedule.reminderTime'))
      ? await once(`schedule-reminders:${date}`, () => sendScheduleReminders(now))
      : false;
  try {
    await applyPendingSchedules();
  } catch (err) {
    logger.error({ err }, 'Applying pending crop schedules failed');
  }
  return { missed, reminders };
}
