import { prisma } from '../../database/prisma';
import { istNow, once } from '../../jobs/dailyJobs';
import { logger } from '../../utils/logger';
import { filesService } from '../files/files.service';
import { sendMeetingReminders } from '../meetings/meetings.jobs';
import { runReportJobs } from '../reports/reports.jobs';
import { runScheduleJobs } from '../schedules/schedules.jobs';
import { runSupportJobs } from '../support/support.jobs';
import { runTaskJobs } from '../field-work/tasks.jobs';
import { runFieldOpsJobs } from '../field-work/field-ops.jobs';
import { getSetting } from '../settings/settings.service';
import { runAppAuthJobs } from '../app-auth/app-auth.jobs';
import { runFarmerHomeJobs } from '../farmer-app/education.jobs';
import { runCommerceJobs } from '../commerce/commerce.jobs';
import { notify } from './notifications.engine';
import { notificationsService } from './notifications.service';

/**
 * SCT scheduled jobs (Development Plan §1.8), checked every minute:
 * - scheduled admin messages whose time has come;
 * - birthday wishes for farmers once a day at the Settings time (IST);
 * - daily cleanup: notifications past the retention days, uploads never used;
 * - crop schedules (step 14): Missed marking on the first tick of the IST day, then reminders at the Settings time;
 * - support (step 15): resolved tickets auto-close after Settings → support.autoCloseDays (first tick of the IST day;
 *   a failure is logged and never stops the other jobs);
 * - meetings (step 16): due meeting reminders on every tick (a failure is logged and never stops the other jobs).
 * - commerce (Q194 / Q79): orders still Submitted after orders.supplierReminderDays days → one reminder a day.
 * Each daily job records its run in sct_job_runs, so a restart (or a second instance) never repeats it.
 */
export { istNow, once };

export async function sendFarmerBirthdays(now = new Date()) {
  const { month, day } = istNow(now);
  const farmers = await prisma.$queryRaw<{ user_id: string; first_name: string }[]>`
    SELECT f.user_id, f.first_name FROM sct_farmer_profiles f JOIN users u ON u.id = f.user_id
    WHERE f.deleted_at IS NULL AND f.status = 'ACTIVE' AND f.login_enabled AND u.is_active AND u.deleted_at IS NULL
      AND EXTRACT(MONTH FROM f.date_of_birth) = ${month} AND EXTRACT(DAY FROM f.date_of_birth) = ${day}`;
  const names = new Map(farmers.map((f) => [f.user_id, f.first_name]));
  const sent = await notify({ template: 'BIRTHDAY_FARMER', userIds: [...names.keys()], vars: (u) => ({ name: names.get(u) ?? '' }) });
  return { sent };
}

export async function dailyCleanup(now = new Date()) {
  const days = await getSetting<number>('notifications.retentionDays');
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const removed = await prisma.notification.deleteMany({ where: { createdAt: { lt: cutoff } } });
  const files = await filesService.cleanupUnused();
  await prisma.jobRun.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - 90 * 86_400_000) } } });
  return { notifications: removed.count, files };
}

export async function runJobsTick(now = new Date()) {
  await notificationsService.sendDue();
  const { date, hhmm } = istNow(now);
  if (hhmm >= (await getSetting<string>('birthday.farmerSendTime'))) await once(`birthday-farmer:${date}`, () => sendFarmerBirthdays(now));
  if (hhmm >= '02:00') await once(`cleanup:${date}`, () => dailyCleanup(now));
  try {
    await sendMeetingReminders(now);
  } catch (err) {
    logger.error({ err }, 'Meeting reminders failed');
  }
  await runSupportJobs(now);
  await runTaskJobs(now);
  await runFieldOpsJobs(now);
  await runScheduleJobs(now);
  // Report exports (step 20): a failure is logged and never stops the other jobs.
  try {
    await runReportJobs(now);
  } catch (err) {
    logger.error({ err }, 'Report jobs failed');
  }
  // Farmer App API: OTP / session cleanup and account anonymisation; education reminders and weather cache cleanup.
  try {
    await runAppAuthJobs(now);
  } catch (err) {
    logger.error({ err }, 'App auth jobs failed');
  }
  try {
    await runFarmerHomeJobs(now);
  } catch (err) {
    logger.error({ err }, 'Farmer home jobs failed');
  }
  // Commerce (Q194 / Q79): daily reminder about orders still awaiting the supplier's response (logs its own failures).
  await runCommerceJobs(now);
}

export function startSctJobs(): NodeJS.Timeout {
  const run = () => runJobsTick().catch((err) => logger.error({ err }, 'SCT jobs failed'));
  void run();
  const timer = setInterval(run, 60_000);
  timer.unref();
  return timer;
}
