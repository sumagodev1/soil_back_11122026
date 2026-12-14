import type { Prisma } from '@prisma/client';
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
} from './app-auth.accounts';

/**
 * Officer App API A1–A4 (X-App-Type: officer; PRD Module 1). No self-registration: only an Officer created by SCT logs
 * in, with the registered mobile of its live profile. Before the OTP is sent (and again at verify) the account must
 * exist (403 ACCOUNT_NOT_REGISTERED), be ACTIVE (403 ACCOUNT_INACTIVE: Suspended / Deactivated through Deactivate &
 * Reassign, or its linked user inactive) and have Login Permission ON (403 LOGIN_DISABLED); `details` carries
 * `{ field: "supportPhone" }` for the "Contact SCT Admin" button. A deactivated Officer's work has moved to the
 * replacement Officer; the deactivated account itself never logs in again.
 *
 * The RBAC user is the profile's linked user (SCT may link one in A03; it is the officer's own user, so it is kept even
 * when it holds other roles). A profile without one gets, at the first OTP verify, the live user of its Officer app
 * account (when that user is not another live profile's user), else a new user with the OFFICER role. A reused user
 * holding any role besides OFFICER, or linked to a Farmer / Distributor profile, is never given OFFICER:
 * 409 MOBILE_IN_USE (same safety as the Farmer / Distributor side). nextScreen is always DASHBOARD.
 */
export const OFFICER_NOT_REGISTERED = 'This mobile number is not registered as an SCT Vedic Officer. Please contact SCT Admin.';
export const OFFICER_INACTIVE = 'Your account is not active. Please contact SCT Admin.';
export const OFFICER_LOGIN_DISABLED = 'Your login access is not enabled. Please contact SCT Admin.';

const USER_LINKED = 'OFFICER_USER_LINKED';
const VIA = 'officer-app-otp';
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

const profileSelect = { id: true, userId: true, status: true, loginEnabled: true, firstName: true, lastName: true } as const;
type LoginProfile = Prisma.OfficerProfileGetPayload<{ select: typeof profileSelect }>;

/** The live officer profile of a registered mobile (unique among live officers; an ACTIVE one wins if ever two). */
async function profileOf(db: Db, mobile: string): Promise<LoginProfile | null> {
  const rows = await db.officerProfile.findMany({
    where: { mobile, deletedAt: null },
    select: profileSelect,
    orderBy: { createdAt: 'asc' },
  });
  return rows.find((r) => r.status === 'ACTIVE') ?? rows[0] ?? null;
}

/** A1 account checks, in the PRD order: exists → Account Status ACTIVE → Login Permission ON → linked user usable. */
async function gate(db: Db, o: LoginProfile | null): Promise<LoginProfile> {
  if (!o) throw await denied('ACCOUNT_NOT_REGISTERED', OFFICER_NOT_REGISTERED);
  if (o.status !== 'ACTIVE') throw await denied('ACCOUNT_INACTIVE', OFFICER_INACTIVE);
  if (!o.loginEnabled) throw await denied('LOGIN_DISABLED', OFFICER_LOGIN_DISABLED);
  if (o.userId) {
    const u = await db.user.findUnique({ where: { id: o.userId }, select: { isActive: true, deletedAt: true } });
    if (!liveUser(u)) throw await denied('ACCOUNT_INACTIVE', OFFICER_INACTIVE);
  }
  return o;
}

/**
 * The existing user the first login of an unlinked profile would reuse: the user of its Officer app account.
 * 'inactive' when that user exists but is deactivated; null = a new user. A user already linked to another live
 * officer is never reused.
 */
async function reusable(db: Db, mobile: string, officerId: string): Promise<string | 'inactive' | null> {
  const account = await db.appAccount.findUnique({ where: { app_mobile: { app: 'OFFICER', mobile } }, select: { userId: true } });
  if (!account) return null;
  const u = await db.user.findUnique({ where: { id: account.userId }, select: { isActive: true, deletedAt: true } });
  if (u && !u.deletedAt && !u.isActive) return 'inactive';
  if (!liveUser(u)) return null;
  const other = await db.officerProfile.findFirst({
    where: { userId: account.userId, deletedAt: null, NOT: { id: officerId } },
    select: { id: true },
  });
  return other ? null : account.userId;
}

/** True when the user holds any role besides OFFICER or is a live Farmer / Distributor (Officers are staff accounts). */
async function notOfficerOnly(db: Db, userId: string): Promise<boolean> {
  const [roles, farmer, distributor] = await Promise.all([
    db.userRole.count({ where: { userId, role: { deletedAt: null, code: { not: PROFILE_ROLE.officer } } } }),
    db.farmerProfile.count({ where: { userId, deletedAt: null } }),
    db.distributorProfile.count({ where: { userId, deletedAt: null } }),
  ]);
  return roles + farmer + distributor > 0;
}

const nameOf = (o: { firstName: string; lastName: string | null }) => [o.firstName, o.lastName].filter(Boolean).join(' ');

export const officerLoginResolver: AppLoginResolver = {
  inactiveMessage: OFFICER_INACTIVE,

  async check(mobile) {
    const o = await gate(prisma, await profileOf(prisma, mobile));
    if (o.userId) return;
    // Checked before the OTP is sent; login() checks again inside its transaction.
    const reuse = await reusable(prisma, mobile, o.id);
    if (reuse === 'inactive') throw await denied('ACCOUNT_INACTIVE', OFFICER_INACTIVE);
    if (reuse && (await notOfficerOnly(prisma, reuse))) throw mobileInUse();
  },

  async login(tx, mobile, { language, client }) {
    const found = await profileOf(tx, mobile);
    if (found) await tx.$queryRaw`SELECT id FROM sct_officer_profiles WHERE id = ${found.id}::uuid FOR UPDATE`;
    // Re-read under the row lock: two first logins of one profile never create two users.
    const o = await gate(tx, found ? await tx.officerProfile.findUnique({ where: { id: found.id }, select: profileSelect }) : null);
    const roleId = await appRoleId(tx, PROFILE_ROLE.officer);
    const role = { code: PROFILE_ROLE.officer, via: VIA };
    let userId = o.userId;
    if (userId) {
      // The profile's own user (linked by SCT): keep it, and make sure it holds OFFICER.
      await grantAppRole(tx, userId, roleId, client, role);
    } else {
      const reuse = await reusable(tx, mobile, o.id);
      if (reuse === 'inactive') throw await denied('ACCOUNT_INACTIVE', OFFICER_INACTIVE);
      if (reuse) {
        if (await notOfficerOnly(tx, reuse)) throw mobileInUse();
        await grantAppRole(tx, reuse, roleId, client, role);
        userId = reuse;
      } else {
        userId = await createAppUser(tx, roleId, client, { firstName: o.firstName, usernamePrefix: 'o', source: VIA });
      }
      await tx.officerProfile.update({ where: { id: o.id }, data: { userId } });
      await auditService.log(
        { actorId: userId, action: USER_LINKED, entityType: 'officer', entityId: o.id, newValues: { userId, via: 'app-otp' }, client },
        tx,
      );
    }
    await upsertAppAccount(tx, 'OFFICER', mobile, userId, language);
    return { userId };
  },

  async sessionUser(userId) {
    const [o, account] = await Promise.all([
      prisma.officerProfile.findFirst({ where: { userId, deletedAt: null }, select: { firstName: true, lastName: true } }),
      prisma.appAccount.findUnique({ where: { app_userId: { app: 'OFFICER', userId } }, select: { language: true } }),
    ]);
    return { name: o ? nameOf(o) : null, language: account?.language ?? null, nextScreen: 'DASHBOARD' };
  },

  async usable(userId) {
    const o = await prisma.officerProfile.findFirst({ where: { userId, deletedAt: null }, select: { status: true, loginEnabled: true } });
    return !!o && o.status === 'ACTIVE' && o.loginEnabled;
  },
};
registerAppLogin('OFFICER', officerLoginResolver);
