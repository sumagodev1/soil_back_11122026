import type { Prisma } from '@prisma/client';
import { prisma } from '../database/prisma';

/**
 * Helpers shared by the SCT daily jobs (notifications, schedules). Each daily job records its run in
 * sct_job_runs under a key such as "birthday-farmer:2026-12-09", so a restart (or a second instance) never
 * repeats it.
 */
const IST_OFFSET_MIN = 330;

/** The IST calendar date, HH:MM, month and day of an instant. */
export function istNow(now = new Date()) {
  const t = new Date(now.getTime() + IST_OFFSET_MIN * 60_000);
  return { date: t.toISOString().slice(0, 10), hhmm: t.toISOString().slice(11, 16), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

/**
 * Runs `fn` once per key. Returns false when another run already took the key. With `retryOnError` (only for
 * jobs that are safe to run again, e.g. one atomic transaction) a failed run gives the key back, so a later
 * tick retries it; otherwise the key stays taken and the error is rethrown.
 */
export async function once(key: string, fn: () => Promise<unknown>, opts: { retryOnError?: boolean } = {}) {
  // skipDuplicates: a run already recorded is not an error (and is not logged as one).
  const claimed = await prisma.jobRun.createMany({ data: [{ key }], skipDuplicates: true });
  if (!claimed.count) return false;
  let result: unknown;
  try {
    result = await fn();
  } catch (err) {
    if (opts.retryOnError) await prisma.jobRun.delete({ where: { key } }).catch(() => undefined);
    throw err;
  }
  await prisma.jobRun.update({ where: { key }, data: { result: (result ?? null) as Prisma.InputJsonValue } });
  return true;
}
