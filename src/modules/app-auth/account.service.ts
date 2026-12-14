import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { auditService } from '../../shared/audit/audit.service';
import { AppError, ConflictError, ForbiddenError, ValidationError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { authRepository } from '../auth/auth.repository';
import { ENTITY as FARMER_ENTITY, FarmerAudit } from '../farmers/farmers.shared';
import type { OwnFarmer } from '../farmer-app/farmer-app.service';
import { afterCommitPushes } from '../notifications/notifications.engine';
import { getSetting } from '../settings/settings.service';
import { holdsNonFarmerRole, mobileInUse, NUMBER_TAKEN, reusedUser } from './app-auth.accounts';
import { checkOtp, consumeOtp, startOtp, type OtpSent } from './app-auth.otp';
import { endAppSessions, markAppSessionsEnded } from './app-auth.sessions';
import type { DeleteAccountInput, MobileChangeRequestInput, MobileChangeVerifyInput } from './app-auth.validator';
import { deviceTokens } from './device-tokens.service';

/** Farmer self-service account actions (Farmer App API F2.8, F2.9, F2.19, F2.20), each confirmed with an OTP. */

type Db = Prisma.TransactionClient | typeof prisma;
const DELETION_OFF = 'Account deletion is not available. Please contact SCT support.';
const maskMobile = (m: string) => `${m.slice(0, 2)}XXXXXX${m.slice(8)}`;

/** The new number must not belong to any other account (officer, other farmer, someone else's distributor, an app login with a farmer). */
async function assertNewMobileFree(db: Db, mobile: string, me: OwnFarmer) {
  const [officer, farmer, distributor, account] = await Promise.all([
    db.officerProfile.findFirst({ where: { mobile, deletedAt: null }, select: { id: true } }),
    db.farmerProfile.findFirst({ where: { mobile, deletedAt: null, NOT: { id: me.id } }, select: { id: true } }),
    db.distributorProfile.findFirst({ where: { mobile, deletedAt: null }, select: { userId: true } }),
    db.appAccount.findUnique({ where: { app_mobile: { app: 'FARMER', mobile } }, select: { userId: true } }),
  ]);
  if (officer || farmer || (distributor && distributor.userId !== me.userId)) throw new ConflictError(NUMBER_TAKEN);
  if (account && account.userId !== me.userId) {
    const theirs = await db.farmerProfile.findFirst({ where: { userId: account.userId, deletedAt: null }, select: { id: true } });
    if (theirs) throw new ConflictError(NUMBER_TAKEN);
  }
  // Same rule as the farmer login (A1 / A3): a number whose login would reuse a user holding another role → 409.
  const owner = await reusedUser(db, mobile, null);
  if (owner && (await holdsNonFarmerRole(db, owner))) throw mobileInUse();
}

/** The farmer-app user itself must hold FARMER only (A1 / A3 rule): otherwise the new number would log in to that user. */
async function assertFarmerOnly(db: Db, me: OwnFarmer) {
  if (await holdsNonFarmerRole(db, me.userId)) throw mobileInUse();
}

/** Q82 / Q158: the farmer changes the mobile in the app only when Settings allow it; otherwise only an Admin does. */
export const MOBILE_CHANGE_ADMIN_ONLY = 'Contact SCT support to change your mobile number.';
async function assertSelfMobileChange() {
  if (!(await getSetting<boolean>('farmer.selfMobileChange')))
    throw new AppError(403, 'MOBILE_CHANGE_ADMIN_ONLY', MOBILE_CHANGE_ADMIN_ONLY);
}

async function assertDeletionEnabled() {
  if (!(await getSetting<boolean>('farmer.accountDeletionEnabled'))) throw new ForbiddenError(DELETION_OFF);
}

export const farmerAccountService = {
  /** F2.8 (Setting farmer.selfMobileChange on): OTP to the new number (a repeat within the resend wait returns the same request). */
  async requestMobileChange(me: OwnFarmer, input: MobileChangeRequestInput, client: ClientInfo): Promise<OtpSent> {
    await assertSelfMobileChange();
    const profile = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: me.id }, select: { mobile: true } });
    if (input.newMobile === profile.mobile)
      throw new ValidationError([{ field: 'body.newMobile', message: 'This is your current mobile number.' }]);
    await assertNewMobileFree(prisma, input.newMobile, me);
    const dist = await prisma.distributorProfile.findFirst({ where: { userId: me.userId, deletedAt: null }, select: { id: true } });
    if (dist) throw new ConflictError('Your number is also used for your Distributor account. Please contact SCT Admin to change it.');
    await assertFarmerOnly(prisma, me);
    return startOtp({
      scope: { app: 'FARMER', purpose: 'MOBILE_CHANGE', userId: me.userId },
      mobile: input.newMobile,
      reuseWithinCooldown: true,
      ipAddress: client.ipAddress,
      language: me.language,
    });
  },

  /** F2.9 (Setting farmer.selfMobileChange on): verifies the OTP and moves the account to the new number; every other session of the user ends. */
  async verifyMobileChange(me: OwnFarmer, input: MobileChangeVerifyInput, sessionId: string, client: ClientInfo) {
    await assertSelfMobileChange();
    const row = await checkOtp(input.otpRequestId, { app: 'FARMER', purpose: 'MOBILE_CHANGE', userId: me.userId }, input.otp);
    const newMobile = row.mobile;
    await prisma.$transaction(async (tx) => {
      await consumeOtp(tx, row.id);
      await tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${me.id}::uuid FOR UPDATE`;
      await assertNewMobileFree(tx, newMobile, me);
      await assertFarmerOnly(tx, me);
      const before = await tx.farmerProfile.findUniqueOrThrow({ where: { id: me.id }, select: { mobile: true, whatsappConfirmed: true } });
      // An app login left on the new number by someone without a farmer profile is dropped.
      await tx.appAccount.deleteMany({ where: { app: 'FARMER', mobile: newMobile, NOT: { userId: me.userId } } });
      await tx.farmerProfile.update({
        where: { id: me.id },
        data: { mobile: newMobile, whatsappConfirmed: input.isWhatsappNumber, whatsappConfirmedAt: new Date(), updatedById: me.userId },
      });
      await tx.appAccount.upsert({
        where: { app_userId: { app: 'FARMER', userId: me.userId } },
        create: { app: 'FARMER', userId: me.userId, mobile: newMobile, language: me.language },
        update: { mobile: newMobile },
      });
      await authRepository.revokeAllForUser(me.userId, tx, sessionId);
      await markAppSessionsEnded(tx, { userId: me.userId, NOT: { familyId: sessionId } }, 'MOBILE_CHANGED');
      const current = await tx.appSession.findUnique({ where: { familyId: sessionId }, select: { deviceId: true, app: true } });
      await deviceTokens.removeForUser(tx, me.userId, 'FARMER', current?.app === 'FARMER' ? current.deviceId : null);
      await auditService.log(
        {
          actorId: me.userId,
          action: FarmerAudit.UPDATED,
          entityType: FARMER_ENTITY,
          entityId: me.id,
          oldValues: { mobile: before.mobile, whatsappConfirmed: before.whatsappConfirmed },
          newValues: { mobile: newMobile, whatsappConfirmed: input.isWhatsappNumber, via: 'farmer-app' },
          client,
        },
        tx,
      );
    });
    return { mobileMasked: maskMobile(newMobile), isWhatsappNumber: input.isWhatsappNumber };
  },

  /** F2.19: OTP to the farmer's own number before deleting the account. */
  async requestDeletion(me: OwnFarmer, client: ClientInfo): Promise<OtpSent> {
    await assertDeletionEnabled();
    const profile = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: me.id }, select: { mobile: true } });
    return startOtp({
      scope: { app: 'FARMER', purpose: 'ACCOUNT_DELETE', userId: me.userId },
      mobile: profile.mobile,
      reuseWithinCooldown: true,
      ipAddress: client.ipAddress,
      language: me.language,
    });
  },

  /**
   * F2.20: soft-deletes the farmer at once (anonymised later by the daily job), cancels Scheduled visits and ends
   * the farmer-app sessions. The RBAC user is kept (it may also be a Distributor's user).
   */
  async deleteAccount(me: OwnFarmer, input: DeleteAccountInput, client: ClientInfo) {
    await assertDeletionEnabled();
    const row = await checkOtp(input.otpRequestId, { app: 'FARMER', purpose: 'ACCOUNT_DELETE', userId: me.userId }, input.otp);
    const reason = input.reason ?? null;
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        await consumeOtp(tx, row.id);
        await tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${me.id}::uuid FOR UPDATE`;
        const now = new Date();
        await tx.accountDeletion.create({ data: { farmerId: me.id, userId: me.userId, reason, status: 'SUBMITTED', requestedAt: now } });
        await tx.farmerProfile.update({
          where: { id: me.id },
          data: { deletedAt: now, loginEnabled: false, statusReason: 'Deleted by the farmer in the app', updatedById: me.userId },
        });
        await tx.farmVisitRequest.updateMany({
          where: { farmerId: me.id, status: 'SCHEDULED' },
          data: { status: 'CANCELLED', cancelledAt: now, cancelSource: 'FARMER', cancelReason: 'Farmer deleted the account' },
        });
        await tx.appAccount.deleteMany({ where: { app: 'FARMER', userId: me.userId } });
        const [officer, distributor] = await Promise.all([
          tx.officerProfile.findFirst({ where: { userId: me.userId, deletedAt: null }, select: { id: true } }),
          tx.distributorProfile.findFirst({ where: { userId: me.userId, deletedAt: null }, select: { id: true } }),
        ]);
        if (!officer && !distributor) {
          await authRepository.revokeAllForUser(me.userId, tx);
          await markAppSessionsEnded(tx, { userId: me.userId }, 'ACCOUNT_DELETED');
        } else {
          await endAppSessions(tx, { userId: me.userId, app: 'FARMER' }, 'ACCOUNT_DELETED');
        }
        await deviceTokens.removeForUser(tx, me.userId, 'FARMER');
        await auditService.log(
          {
            actorId: me.userId,
            action: FarmerAudit.DELETED,
            entityType: FARMER_ENTITY,
            entityId: me.id,
            newValues: { by: 'farmer', reason },
            client,
          },
          tx,
        );
      }),
    );
    return { status: 'SUBMITTED' as const };
  },
};
