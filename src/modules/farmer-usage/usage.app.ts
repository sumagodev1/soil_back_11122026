import { prisma } from '../../database/prisma';
import type { OwnFarmer } from '../farmer-app/farmer-app.service';
import { getSetting } from '../settings/settings.service';
import type { SessionsInput } from './farmer-usage.validator';

/**
 * Farmer App usage (F12.6; step 19). Sessions are counted / capped with Settings → Ranking as they reach the server
 * (later setting changes never recompute). Offline re-sends (same farmer and start time) are duplicates. Nothing here
 * is ever shown to the farmer.
 */
const SKEW_MS = 5 * 60_000;
const MAX_AGE_MS = 90 * 86_400_000;

export async function rankingRules() {
  const [newVisitGapMinutes, minSessionSeconds, sessionCapMinutes] = await Promise.all([
    getSetting<number>('ranking.newVisitGapMinutes'),
    getSetting<number>('ranking.minSessionSeconds'),
    getSetting<number>('ranking.sessionCapMinutes'),
  ]);
  return { newVisitGapMinutes, minSessionSeconds, sessionCapMinutes };
}

export const usageAppService = {
  config: rankingRules,

  /** F12.6: `{accepted, duplicates, rejected}`; rejected items are skipped, not an error. */
  async sessions(me: OwnFarmer, input: SessionsInput) {
    const rules = await rankingRules();
    const now = Date.now();
    let rejected = 0;
    const rows: { farmerId: string; startedAt: Date; endedAt: Date; foregroundSec: number; counted: boolean; countedSec: number }[] = [];
    for (const s of input.sessions) {
      const start = Date.parse(s.startedAt);
      const end = Date.parse(s.endedAt);
      const durationSec = Math.floor((end - start) / 1000);
      if (end > now + SKEW_MS || start < now - MAX_AGE_MS || s.foregroundSec > durationSec + 60) {
        rejected++;
        continue;
      }
      const foregroundSec = Math.min(s.foregroundSec, durationSec);
      const counted = foregroundSec >= rules.minSessionSeconds;
      rows.push({
        farmerId: me.id,
        startedAt: new Date(start),
        endedAt: new Date(end),
        foregroundSec,
        counted,
        countedSec: counted ? Math.min(foregroundSec, rules.sessionCapMinutes * 60) : 0,
      });
    }
    const { count } = rows.length ? await prisma.appUsageSession.createMany({ data: rows, skipDuplicates: true }) : { count: 0 };
    return { accepted: count, duplicates: rows.length - count, rejected };
  },
};
