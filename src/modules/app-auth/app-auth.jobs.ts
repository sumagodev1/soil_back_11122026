import { prisma } from '../../database/prisma';
import { once } from '../../jobs/dailyJobs';
import { auditService } from '../../shared/audit/audit.service';
import { logger } from '../../utils/logger';
import { ENTITY as FARMER_ENTITY, FarmerAudit } from '../farmers/farmers.shared';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';

/**
 * Farmer App API "auth" group jobs, called every minute from runJobsTick (notifications.jobs.ts); each runs once
 * per IST day (job_runs keys app-auth-cleanup:<date> and farmer-anonymise:<date>).
 */
const OTP_KEEP_DAYS = 7;
const SESSION_KEEP_DAYS = 30;
const DAY = 86_400_000;

/** Deletes OTP rows older than 7 days and app-session rows that ended more than 30 days ago. */
export async function cleanupOtpRequests(now = new Date()) {
  const otps = await prisma.otpRequest.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - OTP_KEEP_DAYS * DAY) } } });
  const sessions = await prisma.appSession.deleteMany({ where: { endedAt: { lt: new Date(now.getTime() - SESSION_KEEP_DAYS * DAY) } } });
  return { otpRequests: otps.count, appSessions: sessions.count };
}

/**
 * F2.20 follow-up: SUBMITTED deletions older than farmer.deletionGraceDays. A farmer an admin restored meanwhile
 * gets CANCELLED; otherwise the personal data is cleared (name "Deleted farmer", mobile 0000000000, no DOB, photo,
 * addresses, farm pin, WhatsApp or language) and the row becomes ANONYMISED. One transaction per farmer.
 */
export async function anonymiseDeletedFarmers(now = new Date()) {
  const grace = await getSetting<number>('farmer.deletionGraceDays');
  const due = await prisma.accountDeletion.findMany({
    where: { status: 'SUBMITTED', requestedAt: { lte: new Date(now.getTime() - grace * DAY) } },
    include: { farmer: { select: { id: true, deletedAt: true } } },
    orderBy: { requestedAt: 'asc' },
  });
  let anonymised = 0;
  let cancelled = 0;
  for (const d of due) {
    if (!d.farmer.deletedAt) {
      await prisma.accountDeletion.update({ where: { id: d.id }, data: { status: 'CANCELLED', processedAt: now } });
      cancelled++;
      continue;
    }
    await prisma.$transaction(async (tx) => {
      await tx.farmerProfile.update({
        where: { id: d.farmerId },
        data: {
          firstName: 'Deleted farmer',
          lastName: null,
          mobile: '0000000000',
          dateOfBirth: null,
          photoKey: null,
          address: null,
          farmAddress: null,
          farmLatitude: null,
          farmLongitude: null,
          whatsappConfirmed: null,
          whatsappConfirmedAt: null,
          language: null,
        },
      });
      await tx.accountDeletion.update({ where: { id: d.id }, data: { status: 'ANONYMISED', processedAt: now } });
      await auditService.log(
        { actorId: null, action: FarmerAudit.UPDATED, entityType: FARMER_ENTITY, entityId: d.farmerId, newValues: { anonymised: true } },
        tx,
      );
    });
    anonymised++;
  }
  return { anonymised, cancelled };
}

export async function runAppAuthJobs(now = new Date()): Promise<void> {
  const date = todayIst(now);
  try {
    await once(`app-auth-cleanup:${date}`, () => cleanupOtpRequests(now));
  } catch (err) {
    logger.error({ err }, 'App auth cleanup failed');
  }
  try {
    await once(`farmer-anonymise:${date}`, () => anonymiseDeletedFarmers(now), { retryOnError: true });
  } catch (err) {
    logger.error({ err }, 'Farmer anonymisation failed');
  }
}
