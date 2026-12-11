import type { ReportExport } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { istNow, once } from '../../jobs/dailyJobs';
import { logger } from '../../utils/logger';
import { storage } from '../files/files.storage';
import { generateExport, GENERIC_FAILURE, notifyFailed } from './reports.exports';

/**
 * Report jobs (step 20), run from runJobsTick: requeue / fail stuck exports, prepare up to 2 QUEUED exports per tick
 * (oldest first, FOR UPDATE SKIP LOCKED so two instances never take the same one) and, once per IST day at 02:30 or
 * later, expire READY files past their retention.
 */
export const STUCK_AFTER_MS = 30 * 60_000;
export const MAX_ATTEMPTS = 3;
export const CLAIM_PER_TICK = 2;

/** PROCESSING for more than 30 minutes (a crashed worker): back to QUEUED, or FAILED after 3 attempts. */
export async function recoverStuck(now = new Date()) {
  const stuck = await prisma.reportExport.findMany({
    where: { status: 'PROCESSING', startedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } },
  });
  for (const e of stuck) {
    if (e.attempts < MAX_ATTEMPTS) {
      await prisma.reportExport.updateMany({ where: { id: e.id, status: 'PROCESSING' }, data: { status: 'QUEUED', startedAt: null } });
    } else {
      const r = await prisma.reportExport.updateMany({
        where: { id: e.id, status: 'PROCESSING' },
        data: { status: 'FAILED', error: GENERIC_FAILURE, completedAt: now },
      });
      if (r.count)
        await notifyFailed({ ...e, status: 'FAILED', error: GENERIC_FAILURE }).catch((err) =>
          logger.error({ err }, 'Report failure notification failed'),
        );
    }
  }
  return stuck.length;
}

/** Claims up to 2 QUEUED exports (oldest first) and prepares them one by one. */
export async function processQueued(now = new Date()) {
  const claimed = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE sct_report_exports SET status = 'PROCESSING', started_at = now(), attempts = attempts + 1, updated_at = now()
     WHERE id IN (SELECT id FROM sct_report_exports WHERE status = 'QUEUED' ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT ${CLAIM_PER_TICK})
    RETURNING id::text AS id`;
  const done: ReportExport[] = [];
  for (const { id } of claimed) {
    const e = await prisma.reportExport.findUnique({ where: { id } });
    if (e) done.push(await generateExport(e, now));
  }
  return done;
}

/** READY files past expires_at → EXPIRED; the file and its StoredFile are removed. */
export async function expireExports(now = new Date()) {
  const rows = await prisma.reportExport.findMany({
    where: { status: 'READY', expiresAt: { lt: now } },
    select: { id: true, fileKey: true },
  });
  for (const r of rows) {
    await prisma.$transaction(async (tx) => {
      await tx.reportExport.update({ where: { id: r.id }, data: { status: 'EXPIRED', fileKey: null } });
      if (r.fileKey) await tx.storedFile.deleteMany({ where: { key: r.fileKey } });
    });
    if (r.fileKey) await storage.remove(r.fileKey).catch((err) => logger.warn({ err, key: r.fileKey }, 'Report file could not be removed'));
  }
  return { expired: rows.length };
}

export async function runReportJobs(now = new Date()) {
  await recoverStuck(now);
  await processQueued(now);
  const { date, hhmm } = istNow(now);
  if (hhmm >= '02:30') await once(`report-exports-expire:${date}`, () => expireExports(now), { retryOnError: true });
}
