import { prisma } from '../../database/prisma';
import { istNow, once } from '../../jobs/dailyJobs';
import { logger } from '../../utils/logger';
import { getSetting } from '../settings/settings.service';
import { TicketEvent } from './support.shared';

/**
 * Support jobs (step 15), run by the SCT jobs tick: once per IST day, RESOLVED tickets resolved more than
 * support.autoCloseDays days ago are CLOSED in one transaction (an AUTO_CLOSED history event each). A failed
 * run gives its day key back (retried on the next tick) and is logged; it never stops the other jobs.
 */
export async function autoCloseResolvedTickets(now = new Date()) {
  const days = await getSetting<number>('support.autoCloseDays');
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const reason = `Closed automatically ${days} days after it was resolved`;
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        UPDATE sct_support_tickets
           SET status = 'CLOSED', closed_at = ${now}, closed_by = NULL, close_reason = ${reason}, updated_at = ${now}
         WHERE status = 'RESOLVED' AND resolved_at < ${cutoff}
        RETURNING id::text AS id`;
      if (rows.length)
        await tx.ticketEvent.createMany({
          data: rows.map((r) => ({
            ticketId: r.id,
            event: TicketEvent.AUTO_CLOSED,
            fromValue: 'RESOLVED',
            toValue: 'CLOSED',
            note: reason,
            createdAt: now,
          })),
        });
      return { closed: rows.length };
    },
    { timeout: 120_000 },
  );
}

export async function runSupportJobs(now = new Date()) {
  const { date } = istNow(now);
  try {
    await once(`support-autoclose:${date}`, () => autoCloseResolvedTickets(now), { retryOnError: true });
  } catch (err) {
    logger.error({ err }, 'Support auto-close job failed');
  }
}
