import { prisma } from '../../database/prisma';
import { istNow, once } from '../../jobs/dailyJobs';
import { logger } from '../../utils/logger';
import { notify } from '../notifications/notifications.engine';
import { addDays } from '../schedules/schedules.shared';
import { getSetting } from '../settings/settings.service';
import { weatherService } from './dashboard.weather';
import { educationService } from './education.service';

/**
 * Farmer App API "education" group jobs, called every minute from runJobsTick (notifications.jobs.ts):
 * - at/after Settings → eduFarmer.reminderTime (IST), once a day: EDU_CONTENT_PENDING to farmers with pending mandatory
 *   videos / articles, at most every eduFarmer.reminderDays days per farmer (stops once everything is done);
 * - at/after 02:15 IST, once a day: weather cache rows older than 24 h are removed.
 * A failure is logged and never stops the other jobs.
 */
const istStart = (day: string) => new Date(`${day}T00:00:00+05:30`);

export async function sendEducationReminders(now = new Date()) {
  const days = await getSetting<number>('eduFarmer.reminderDays');
  const farmers = await prisma.$queryRaw<{ user_id: string; first_name: string }[]>`
    SELECT f.user_id, f.first_name FROM sct_farmer_profiles f JOIN users u ON u.id = f.user_id
    WHERE f.deleted_at IS NULL AND f.status = 'ACTIVE' AND f.login_enabled AND u.is_active AND u.deleted_at IS NULL`;
  if (!farmers.length) return { sent: 0 };
  const names = new Map(farmers.map((f) => [f.user_id, f.first_name]));
  const pending = await educationService.pendingByUser([...names.keys()]);
  const due = [...pending].filter(([, p]) => p.videos + p.articles > 0).map(([u]) => u);
  if (!due.length) return { sent: 0 };
  // Last reminder on or after the IST day (reminderDays − 1) days ago → not yet.
  const cutoff = istStart(addDays(istNow(now).date, -(days - 1)));
  const recent = await prisma.notification.findMany({
    where: { type: 'EDU_CONTENT_PENDING', userId: { in: due }, createdAt: { gte: cutoff } },
    select: { userId: true },
    distinct: ['userId'],
  });
  const skip = new Set(recent.map((r) => r.userId));
  const userIds = due.filter((u) => !skip.has(u));
  if (!userIds.length) return { sent: 0 };
  const sent = await notify({
    template: 'EDU_CONTENT_PENDING',
    userIds,
    vars: (u) => {
      const p = pending.get(u)!;
      return { name: names.get(u) ?? '', videos: String(p.videos), articles: String(p.articles) };
    },
    deepLink: (u) => ({ screen: 'EDU_CONTENT', params: { tab: pending.get(u)!.videos > 0 ? 'VIDEOS' : 'ARTICLES' } }),
  });
  return { sent };
}

export const cleanupWeatherCache = (now = new Date()) => weatherService.cleanup(now);

export async function runFarmerHomeJobs(now = new Date()): Promise<void> {
  const { date, hhmm } = istNow(now);
  try {
    if (hhmm >= (await getSetting<string>('eduFarmer.reminderTime')))
      await once(`edu-farmer-reminder:${date}`, () => sendEducationReminders(now), { retryOnError: false });
  } catch (err) {
    logger.error({ err }, 'Education reminders failed');
  }
  try {
    if (hhmm >= '02:15') await once(`weather-cache-cleanup:${date}`, () => cleanupWeatherCache(now), { retryOnError: true });
  } catch (err) {
    logger.error({ err }, 'Weather cache cleanup failed');
  }
}
