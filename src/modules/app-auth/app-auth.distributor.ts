import type { Prisma, VerificationStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { auditService } from '../../shared/audit/audit.service';
import { AppError } from '../../shared/errors/AppError';
import { PROFILE_ROLE } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import {
  appRoleId,
  createAppUser,
  grantAppRole,
  liveUser,
  mobileInUse,
  registerAppLogin,
  upsertAppAccount,
  type AppLoginResolver,
  type NextScreen,
} from './app-auth.accounts';

/**
 * Distributor App API A1–A4 (X-App-Type: distributor). Only a Distributor created by SCT (or added by an eligible
 * Distributor and activated by SCT) logs in, with the registered mobile of its live profile: before the OTP is sent
 * the account must exist (403 ACCOUNT_NOT_REGISTERED), be ACTIVE (403 ACCOUNT_INACTIVE) and have login on
 * (403 LOGIN_DISABLED); `details` carries `{ field: "supportPhone" }` for the "Contact SCT Admin" button.
 *
 * The RBAC user is the profile's linked user. A profile without one gets, at the first OTP verify, the live user of
 * its Distributor app account, else the user of a live Farmer with the same mobile (one person, one user), else a new
 * user with the DISTRIBUTOR role. A reused user holding any role besides DISTRIBUTOR (FARMER, OFFICER, an admin role)
 * is never given DISTRIBUTOR: 409 MOBILE_IN_USE (same safety as the Farmer side).
 *
 * The Profile Verification Status never blocks login: A3 / A4 answer nextScreen + profileStatus (+ rejectionRemarks)
 * and the /distributor business APIs answer 403 PROFILE_NOT_APPROVED until it is APPROVED (API doc §5.6).
 */
export const DIST_NOT_REGISTERED = 'This mobile number is not registered with SCT Vedic. Please contact SCT Admin.';
export const DIST_INACTIVE = 'Your account is not active. Please contact SCT Admin.';
export const DIST_LOGIN_DISABLED = 'Your login access is not enabled. Please contact SCT Admin.';

const USER_LINKED = 'DISTRIBUTOR_USER_LINKED';
const VIA = 'distributor-app-otp';
type Db = Prisma.TransactionClient | typeof prisma;

/** C1 supportPhone: company.supportPhone, else support.helplineNumber. */
async function supportPhone(): Promise<string | null> {
  const [company, helpline] = await Promise.all([getSetting<string>('company.supportPhone'), getSetting<string>('support.helplineNumber')]);
  return company?.trim() || helpline?.trim() || null;
}
async function denied(code: 'ACCOUNT_NOT_REGISTERED' | 'ACCOUNT_INACTIVE' | 'LOGIN_DISABLED', message: string) {
  const phone = await supportPhone();
  return new AppError(403, code, message, phone ? [{ field: 'supportPhone', message: phone }] : []);
}

const profileSelect = { id: true, userId: true, accountStatus: true, loginEnabled: true, ownerName: true } as const;
type LoginProfile = Prisma.DistributorProfileGetPayload<{ select: typeof profileSelect }>;

/** The live distributor profile of a registered mobile (oldest first; the mobile is unique among live distributors). */
const profileOf = (db: Db, mobile: string) =>
  db.distributorProfile.findFirst({ where: { mobile, deletedAt: null }, select: profileSelect, orderBy: { createdAt: 'asc' } });

/** A1 account checks, in the PRD order: exists → Account Status ACTIVE → Login Permission ON → linked user usable. */
async function gate(db: Db, d: LoginProfile | null): Promise<LoginProfile> {
  if (!d) throw await denied('ACCOUNT_NOT_REGISTERED', DIST_NOT_REGISTERED);
  if (d.accountStatus !== 'ACTIVE') throw await denied('ACCOUNT_INACTIVE', DIST_INACTIVE);
  if (!d.loginEnabled) throw await denied('LOGIN_DISABLED', DIST_LOGIN_DISABLED);
  if (d.userId) {
    const u = await db.user.findUnique({ where: { id: d.userId }, select: { isActive: true, deletedAt: true } });
    if (!liveUser(u)) throw await denied('ACCOUNT_INACTIVE', DIST_INACTIVE);
  }
  return d;
}

/**
 * The existing user the first login of an unlinked profile would reuse: the user of its Distributor app account, else
 * the user of a live Farmer with this mobile. 'inactive' when that user exists but is deactivated; null = a new user.
 * A user already linked to another live distributor is never reused.
 */
async function reusable(db: Db, mobile: string, distributorId: string): Promise<string | 'inactive' | null> {
  const account = await db.appAccount.findUnique({ where: { app_mobile: { app: 'DISTRIBUTOR', mobile } }, select: { userId: true } });
  const farmer = account
    ? null
    : await db.farmerProfile.findFirst({ where: { mobile, deletedAt: null, userId: { not: null } }, select: { userId: true } });
  const candidate = account?.userId ?? farmer?.userId ?? null;
  if (!candidate) return null;
  const u = await db.user.findUnique({ where: { id: candidate }, select: { isActive: true, deletedAt: true } });
  if (u && !u.deletedAt && !u.isActive) return 'inactive';
  if (!liveUser(u)) return null;
  const other = await db.distributorProfile.findFirst({
    where: { userId: candidate, deletedAt: null, NOT: { id: distributorId } },
    select: { id: true },
  });
  return other ? null : candidate;
}

/** True when the user holds any role besides DISTRIBUTOR (its Distributor-app token would carry that role). */
async function holdsNonDistributorRole(db: Db, userId: string): Promise<boolean> {
  const n = await db.userRole.count({ where: { userId, role: { deletedAt: null, code: { not: PROFILE_ROLE.distributor } } } });
  return n > 0;
}

const NEXT_SCREEN: Record<VerificationStatus, NextScreen> = {
  NOT_STARTED: 'BUSINESS_PROFILE_FORM',
  DRAFT: 'BUSINESS_PROFILE_FORM',
  PENDING_VERIFICATION: 'PROFILE_UNDER_VERIFICATION',
  REJECTED: 'PROFILE_REJECTED',
  APPROVED: 'DASHBOARD',
};

export const distributorLoginResolver: AppLoginResolver = {
  inactiveMessage: DIST_INACTIVE,

  async check(mobile) {
    const d = await gate(prisma, await profileOf(prisma, mobile));
    if (d.userId) return;
    // Checked before the OTP is sent; login() checks again inside its transaction.
    const reuse = await reusable(prisma, mobile, d.id);
    if (reuse === 'inactive') throw await denied('ACCOUNT_INACTIVE', DIST_INACTIVE);
    if (reuse && (await holdsNonDistributorRole(prisma, reuse))) throw mobileInUse();
  },

  async login(tx, mobile, { language, client }) {
    const found = await profileOf(tx, mobile);
    if (found) await tx.$queryRaw`SELECT id FROM sct_distributor_profiles WHERE id = ${found.id}::uuid FOR UPDATE`;
    // Re-read under the row lock: two first logins of one profile never create two users.
    const d = await gate(tx, found ? await tx.distributorProfile.findUnique({ where: { id: found.id }, select: profileSelect }) : null);
    const roleId = await appRoleId(tx, PROFILE_ROLE.distributor);
    const role = { code: PROFILE_ROLE.distributor, via: VIA };
    let userId = d.userId;
    if (userId) {
      // The profile's own user (linked by SCT): keep it, and make sure it holds DISTRIBUTOR.
      await grantAppRole(tx, userId, roleId, client, role);
    } else {
      const reuse = await reusable(tx, mobile, d.id);
      if (reuse === 'inactive') throw await denied('ACCOUNT_INACTIVE', DIST_INACTIVE);
      if (reuse) {
        if (await holdsNonDistributorRole(tx, reuse)) throw mobileInUse();
        await grantAppRole(tx, reuse, roleId, client, role);
        userId = reuse;
      } else {
        userId = await createAppUser(tx, roleId, client, { firstName: d.ownerName, usernamePrefix: 'd', source: VIA });
      }
      await tx.distributorProfile.update({ where: { id: d.id }, data: { userId } });
      await auditService.log(
        { actorId: userId, action: USER_LINKED, entityType: 'distributor', entityId: d.id, newValues: { userId, via: 'app-otp' }, client },
        tx,
      );
    }
    await upsertAppAccount(tx, 'DISTRIBUTOR', mobile, userId, language);
    return { userId };
  },

  async sessionUser(userId) {
    const [d, account] = await Promise.all([
      prisma.distributorProfile.findFirst({
        where: { userId, deletedAt: null },
        select: { ownerName: true, verificationStatus: true, verificationRemarks: true },
      }),
      prisma.appAccount.findUnique({ where: { app_userId: { app: 'DISTRIBUTOR', userId } }, select: { language: true } }),
    ]);
    const status = d?.verificationStatus ?? 'NOT_STARTED';
    return {
      name: d?.ownerName ?? null,
      language: account?.language ?? null,
      nextScreen: NEXT_SCREEN[status],
      profileStatus: status,
      rejectionRemarks: status === 'REJECTED' ? (d?.verificationRemarks ?? null) : null,
    };
  },

  async usable(userId) {
    const d = await prisma.distributorProfile.findFirst({
      where: { userId, deletedAt: null },
      select: { accountStatus: true, loginEnabled: true },
    });
    return !!d && d.accountStatus === 'ACTIVE' && d.loginEnabled;
  },
};
registerAppLogin('DISTRIBUTOR', distributorLoginResolver);
