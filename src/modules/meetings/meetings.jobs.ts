import { prisma } from '../../database/prisma';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { fmtStartsIn, meetingLink, meetingTargetUserIds, meetingVars, templateOf } from './meetings.shared';

/** Reminders older than this are skipped (e.g. after the server was down). */
export const STALE_REMINDER_MS = 6 * 3600_000;
const BATCH = 200;

/**
 * Meeting reminders (step 16), on every jobs tick: due PENDING reminders (oldest first, ≤ 200 per tick, rows
 * locked with SKIP LOCKED so two instances never send one twice). Skipped when the meeting was cancelled, has
 * started, or the reminder is more than 6 hours late; otherwise the targets are told (DAY_OF →
 * MEETING_TODAY_<APP>, BEFORE_START → MEETING_STARTS_SOON_<APP>).
 */
export async function sendMeetingReminders(now = new Date()) {
  return afterCommitPushes(() =>
    prisma.$transaction(
      async (tx) => {
        const due = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM sct_meeting_reminders
          WHERE status = 'PENDING' AND send_at <= ${now}
          ORDER BY send_at, id LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED`;
        let sent = 0;
        let skipped = 0;
        if (!due.length) return { sent, skipped };
        const rows = await tx.meetingReminder.findMany({
          where: { id: { in: due.map((d) => d.id) } },
          include: { meeting: true },
          orderBy: [{ sendAt: 'asc' }, { id: 'asc' }],
        });
        for (const r of rows) {
          const m = r.meeting;
          if (m.status === 'CANCELLED' || now >= m.startAt || r.sendAt.getTime() < now.getTime() - STALE_REMINDER_MS) {
            await tx.meetingReminder.update({ where: { id: r.id }, data: { status: 'SKIPPED' } });
            skipped++;
            continue;
          }
          const startsIn = fmtStartsIn(Math.max(1, Math.round((m.startAt.getTime() - r.sendAt.getTime()) / 60_000)));
          await notify(
            {
              template: templateOf(r.kind === 'DAY_OF' ? 'TODAY' : 'STARTS_SOON', m.app),
              userIds: await meetingTargetUserIds(m.id, tx),
              vars: meetingVars(m, { startsIn }),
              deepLink: meetingLink(m.id),
            },
            tx,
          );
          await tx.meetingReminder.update({ where: { id: r.id }, data: { status: 'SENT', sentAt: now } });
          sent++;
        }
        return { sent, skipped };
      },
      { timeout: 120_000 },
    ),
  );
}
