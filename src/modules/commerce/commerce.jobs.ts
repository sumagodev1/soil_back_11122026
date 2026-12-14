import { prisma } from '../../database/prisma';
import { istNow, once } from '../../jobs/dailyJobs';
import { logger } from '../../utils/logger';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { getSetting } from '../settings/settings.service';
import { orderAdmins } from './commerce.engine';
import { distributorUser } from './commerce.shared';

/**
 * Commerce jobs (Q194 / Q79), run by the SCT jobs tick: once per IST day from REMINDER_TIME, every order still
 * SUBMITTED more than Settings → orders.supplierReminderDays days after submission (0 = off) gets one reminder:
 * the supplier Distributor (ORDER_AWAITING_RESPONSE, Distributor app) or, for SCT Vedic Main Company orders, the
 * administrators who can list AND open the order and every Super Admin (ORDER_AWAITING_RESPONSE_ADMIN). The order
 * remembers the day it was reminded (supplier_reminded_on), so a rerun never repeats a reminder that day.
 */
export const REMINDER_TIME = '09:00';
const BATCH = 500;
const MAX_BATCHES = 20;
const DAY_MS = 86_400_000;

export async function sendUnansweredOrderReminders(now = new Date()) {
  const days = await getSetting<number>('orders.supplierReminderDays');
  if (!days) return { reminded: 0 };
  const { date } = istNow(now);
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  let reminded = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const n = await afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<{ id: string }[]>`
            SELECT id::text AS id FROM sct_orders
             WHERE status = 'SUBMITTED' AND submitted_at < ${cutoff}
               AND supplier_reminded_on IS DISTINCT FROM ${date}::date
             ORDER BY submitted_at, id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`;
          if (!rows.length) return 0;
          const ids = rows.map((r) => r.id);
          // Not an edit of the order: updated_at (the optimistic-lock version) stays.
          await tx.$executeRaw`UPDATE sct_orders SET supplier_reminded_on = ${date}::date WHERE id = ANY(${ids}::uuid[])`;
          const orders = await tx.order.findMany({
            where: { id: { in: ids } },
            select: {
              id: true,
              orderNo: true,
              supplierType: true,
              supplierId: true,
              submittedAt: true,
              buyer: { select: { businessName: true, createdById: true } },
            },
          });
          for (const o of orders) {
            const vars = {
              orderNo: o.orderNo ?? '',
              buyerName: o.buyer.businessName,
              days: String(Math.floor((now.getTime() - (o.submittedAt ?? now).getTime()) / DAY_MS)),
            };
            if (o.supplierType === 'DISTRIBUTOR') {
              const userId = await distributorUser(tx, o.supplierId);
              if (userId)
                await notify(
                  {
                    template: 'ORDER_AWAITING_RESPONSE',
                    userIds: [userId],
                    vars,
                    deepLink: { screen: 'ORDER_RECEIVED_DETAILS', params: { orderId: o.id } },
                  },
                  tx,
                );
            } else {
              await notify(
                {
                  template: 'ORDER_AWAITING_RESPONSE_ADMIN',
                  userIds: await orderAdmins(tx, o.buyer.createdById),
                  vars,
                  deepLink: { screen: 'ORDER', params: { orderId: o.id } },
                },
                tx,
              );
            }
          }
          return rows.length;
        },
        { timeout: 120_000 },
      ),
    );
    reminded += n;
    if (n < BATCH) break;
  }
  return { reminded };
}

export async function runCommerceJobs(now = new Date()) {
  const { date, hhmm } = istNow(now);
  if (hhmm < REMINDER_TIME) return;
  try {
    await once(`order-awaiting-response:${date}`, () => sendUnansweredOrderReminders(now), { retryOnError: true });
  } catch (err) {
    logger.error({ err }, 'Unanswered order reminder job failed');
  }
}
