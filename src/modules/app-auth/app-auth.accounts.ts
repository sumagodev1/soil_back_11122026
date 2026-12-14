import { randomBytes, randomUUID } from 'node:crypto';
import type { AppClient, Prisma } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../../database/prisma';
import { authenticate } from '../../middleware/authenticate';
import { loadAccess, permissionVersion } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { AppError, ConflictError, ForbiddenError } from '../../shared/errors/AppError';
import { generateToken } from '../../utils/crypto';
import { hashPassword } from '../../utils/password';
import type { ClientInfo } from '../../utils/requestContext';
import { ENTITY as FARMER_ENTITY, FarmerAudit, fullName } from '../farmers/farmers.shared';
import { PROFILE_ROLE } from '../profiles/profiles.shared';

/**
 * Who an app login is (Farmer App API A1–A4; Distributor App API A1–A4). Each app registers a resolver: the Farmer app
 * here, the Distributor app in app-auth.distributor.ts, the Officer app in app-auth.officer.ts.
 *
 * Farmer: the mobile → RBAC user mapping lives in sct_app_accounts. A new mobile gets an RBAC user (role FARMER,
 * placeholder e-mail / username, unusable password) at OTP verify, before the registration form (contract D1/D2).
 */
export interface AppLoginResolver {
  /** A1–A3 account check: 403 ACCOUNT_INACTIVE / 409 CONFLICT. */
  check(mobile: string): Promise<void>;
  /** A3, inside the login transaction: the RBAC user id of this mobile (created / linked as needed). */
  login(tx: Prisma.TransactionClient, mobile: string, opts: { language?: string | null; client: ClientInfo }): Promise<{ userId: string }>;
  /** A3 / A4 response: display name, language and the next screen (+ the Distributor profile gate). */
  sessionUser(userId: string): Promise<SessionUser>;
  /** A4: may this user keep using the app (profile ACTIVE, login on)? */
  usable(userId: string): Promise<boolean>;
  /** A4 401 SESSION_REVOKED message when usable() is false (default: the Farmer text). */
  inactiveMessage?: string;
}

export type NextScreen = 'REGISTRATION_FORM' | 'DASHBOARD' | 'BUSINESS_PROFILE_FORM' | 'PROFILE_UNDER_VERIFICATION' | 'PROFILE_REJECTED';
export interface SessionUser {
  name: string | null;
  language: string | null;
  nextScreen: NextScreen;
  /** Distributor only: the Profile Verification Status and the remarks of a rejection (null for the other apps). */
  profileStatus?: string | null;
  rejectionRemarks?: string | null;
}

const resolvers = new Map<AppClient, AppLoginResolver>();
export function registerAppLogin(app: AppClient, resolver: AppLoginResolver) {
  resolvers.set(app, resolver);
}
export function appLoginResolver(app: AppClient): AppLoginResolver {
  const r = resolvers.get(app);
  if (!r) throw new ForbiddenError('OTP login for this app is not available yet.');
  return r;
}

export const ACCOUNT_INACTIVE = 'Your account is inactive. Please contact SCT support.';
export const NUMBER_TAKEN = 'This number is already registered with another account.';
export const MOBILE_IN_USE = 'This mobile number is registered with another SCT account. Please use a different number or contact support.';
const inactive = () => new AppError(403, 'ACCOUNT_INACTIVE', ACCOUNT_INACTIVE);
export const mobileInUse = () => new AppError(409, 'MOBILE_IN_USE', MOBILE_IN_USE);

export const liveUser = (u: { isActive: boolean; deletedAt: Date | null } | null) => !!u && !u.deletedAt && u.isActive;

/**
 * True when the user holds any role besides FARMER (an admin role, OFFICER, DISTRIBUTOR, …). Such a user never becomes
 * a farmer-app login: its farmer-app token would carry that role's permissions. A user with only FARMER (or none) is fine.
 */
export async function holdsNonFarmerRole(db: Prisma.TransactionClient | typeof prisma, userId: string): Promise<boolean> {
  const n = await db.userRole.count({ where: { userId, role: { deletedAt: null, code: { not: PROFILE_ROLE.farmer } } } });
  return n > 0;
}

/**
 * The existing RBAC user a farmer login on this mobile would reuse (same order as login(): the farmer profile's user,
 * else the live user of the farmer app account, else the live user of a Distributor with this mobile), or null.
 */
export async function reusedUser(db: Prisma.TransactionClient | typeof prisma, mobile: string, farmerUserId: string | null) {
  if (farmerUserId) return farmerUserId;
  const account = await db.appAccount.findUnique({ where: { app_mobile: { app: 'FARMER', mobile } }, select: { userId: true } });
  if (account) {
    const u = await db.user.findUnique({ where: { id: account.userId }, select: { isActive: true, deletedAt: true } });
    if (liveUser(u)) return account.userId;
  }
  const dist = await db.distributorProfile.findFirst({
    where: { mobile, deletedAt: null, userId: { not: null } },
    select: { userId: true },
  });
  if (dist?.userId) {
    const u = await db.user.findUnique({ where: { id: dist.userId }, select: { isActive: true, deletedAt: true } });
    if (liveUser(u)) return dist.userId;
  }
  return null;
}

/** The id of a live role by code (FARMER / DISTRIBUTOR); 500 when the SCT seeder has not run. */
export async function appRoleId(db: Prisma.TransactionClient | typeof prisma, code: string) {
  const role = await db.role.findFirst({ where: { code, deletedAt: null }, select: { id: true } });
  if (!role) throw new AppError(500, 'INTERNAL_SERVER_ERROR', `The ${code} role is missing (run the SCT seeder)`);
  return role.id;
}
const farmerRoleId = (db: Prisma.TransactionClient | typeof prisma) => appRoleId(db, PROFILE_ROLE.farmer);

/** Grants an app role (default FARMER) when the user lacks it (bumps perm_version, audited). */
export async function grantAppRole(
  tx: Prisma.TransactionClient,
  userId: string,
  roleId: string,
  client: ClientInfo,
  role: { code: string; via: string } = { code: PROFILE_ROLE.farmer, via: 'farmer-app-otp' },
) {
  const has = await tx.userRole.findUnique({ where: { userId_roleId: { userId, roleId } } });
  if (has) return;
  await tx.userRole.create({ data: { userId, roleId, assignedById: null } });
  await permissionVersion.bumpUsers([userId], tx);
  await auditService.log(
    {
      actorId: userId,
      action: AuditAction.USER_ROLES_UPDATED,
      entityType: 'user',
      entityId: userId,
      newValues: { added: [role.code], via: role.via },
      client,
    },
    tx,
  );
}

/**
 * A new RBAC user for an app mobile (placeholder e-mail on the reserved .invalid TLD; the password is never usable).
 * Defaults are the Farmer app's (first name "Farmer", username f_…, source farmer-app-otp).
 */
export async function createAppUser(
  tx: Prisma.TransactionClient,
  roleId: string,
  client: ClientInfo,
  opts: { firstName?: string; usernamePrefix?: string; source?: string } = {},
) {
  const id = randomUUID();
  await tx.user.create({
    data: {
      id,
      email: `app-${id}@users.sct.invalid`,
      username: `${opts.usernamePrefix ?? 'f'}_${randomBytes(10).toString('hex')}`,
      passwordHash: await hashPassword(generateToken(32)),
      firstName: (opts.firstName ?? 'Farmer').slice(0, 100),
      isActive: true,
    },
  });
  await tx.userRole.create({ data: { userId: id, roleId, assignedById: null } });
  await auditService.log(
    {
      actorId: id,
      action: AuditAction.USER_CREATED,
      entityType: 'user',
      entityId: id,
      newValues: { source: opts.source ?? 'farmer-app-otp' },
      client,
    },
    tx,
  );
  return id;
}

/** Points sct_app_accounts (app, mobile) at the user (one row per mobile and one per user of an app). */
export async function upsertAppAccount(
  tx: Prisma.TransactionClient,
  app: AppClient,
  mobile: string,
  userId: string,
  language?: string | null,
) {
  await tx.appAccount.deleteMany({ where: { app, userId, NOT: { mobile } } });
  await tx.appAccount.upsert({
    where: { app_mobile: { app, mobile } },
    create: { app, mobile, userId, language: language ?? null },
    update: { userId, ...(language ? { language } : {}) },
  });
}

export const farmerLoginResolver: AppLoginResolver = {
  async check(mobile) {
    const [officer, farmer, account] = await Promise.all([
      prisma.officerProfile.findFirst({ where: { mobile, deletedAt: null }, select: { id: true } }),
      prisma.farmerProfile.findFirst({ where: { mobile, deletedAt: null }, select: { status: true, loginEnabled: true, userId: true } }),
      prisma.appAccount.findUnique({ where: { app_mobile: { app: 'FARMER', mobile } }, select: { userId: true } }),
    ]);
    if (officer) throw new ConflictError(NUMBER_TAKEN);
    if (farmer) {
      if (farmer.status !== 'ACTIVE' || !farmer.loginEnabled) throw inactive();
      if (farmer.userId) {
        const u = await prisma.user.findUnique({ where: { id: farmer.userId }, select: { isActive: true, deletedAt: true } });
        if (!liveUser(u)) throw inactive();
      }
    } else if (account) {
      const u = await prisma.user.findUnique({ where: { id: account.userId }, select: { isActive: true, deletedAt: true } });
      if (u && !u.deletedAt && !u.isActive) throw inactive();
    }
    // Checked before the OTP is sent; login() checks again inside its transaction.
    const reuse = await reusedUser(prisma, mobile, farmer ? (farmer.userId ?? null) : null);
    if (reuse && (await holdsNonFarmerRole(prisma, reuse))) throw mobileInUse();
  },

  async login(tx, mobile, { language, client }) {
    const roleId = await farmerRoleId(tx);
    const farmer = await tx.farmerProfile.findFirst({ where: { mobile, deletedAt: null }, select: { id: true, userId: true } });
    let userId: string | null = farmer?.userId ?? null;
    let created = false;

    if (!userId) {
      const account = await tx.appAccount.findUnique({ where: { app_mobile: { app: 'FARMER', mobile } } });
      if (account) {
        const u = await tx.user.findUnique({ where: { id: account.userId }, select: { isActive: true, deletedAt: true } });
        if (u && !u.deletedAt && !u.isActive) throw inactive();
        if (liveUser(u)) userId = account.userId;
      }
      if (!userId) {
        const dist = await tx.distributorProfile.findFirst({
          where: { mobile, deletedAt: null, userId: { not: null } },
          select: { userId: true },
        });
        if (dist?.userId) {
          const u = await tx.user.findUnique({ where: { id: dist.userId }, select: { isActive: true, deletedAt: true } });
          if (u && !u.deletedAt && !u.isActive) throw inactive();
          if (liveUser(u)) userId = dist.userId;
        }
      }
      // One live farmer profile per user: a user already linked to another farmer is not reused for a manual farmer.
      if (userId && farmer) {
        const other = await tx.farmerProfile.findFirst({
          where: { userId, deletedAt: null, NOT: { id: farmer.id } },
          select: { id: true },
        });
        if (other) userId = null;
      }
      if (!userId) {
        userId = await createAppUser(tx, roleId, client);
        created = true;
      }
      if (farmer) {
        await tx.farmerProfile.update({ where: { id: farmer.id }, data: { userId, updatedById: userId } });
        await auditService.log(
          {
            actorId: userId,
            action: FarmerAudit.USER_LINKED,
            entityType: FARMER_ENTITY,
            entityId: farmer.id,
            newValues: { userId, via: 'app-otp' },
            client,
          },
          tx,
        );
      }
    }
    // Never a farmer login on a user with another role (Distributor's / Officer's / an admin user): 409 MOBILE_IN_USE.
    if (!created && (await holdsNonFarmerRole(tx, userId))) throw mobileInUse();
    if (!created) await grantAppRole(tx, userId, roleId, client);
    await upsertAppAccount(tx, 'FARMER', mobile, userId, language);
    if (farmer && language) await tx.farmerProfile.update({ where: { id: farmer.id }, data: { language } });
    return { userId };
  },

  async sessionUser(userId) {
    const [farmer, account] = await Promise.all([
      prisma.farmerProfile.findFirst({ where: { userId, deletedAt: null }, select: { firstName: true, lastName: true, language: true } }),
      prisma.appAccount.findUnique({ where: { app_userId: { app: 'FARMER', userId } }, select: { language: true } }),
    ]);
    return {
      name: farmer ? fullName(farmer) : null,
      language: farmer?.language ?? account?.language ?? null,
      nextScreen: farmer ? 'DASHBOARD' : 'REGISTRATION_FORM',
    };
  },

  async usable(userId) {
    const f = await prisma.farmerProfile.findFirst({ where: { userId, deletedAt: null }, select: { status: true, loginEnabled: true } });
    return !f || (f.status === 'ACTIVE' && f.loginEnabled);
  },
};
registerAppLogin('FARMER', farmerLoginResolver);

/**
 * F1.1–F1.3 guard: a signed-in user holding FARMER. A farmer profile is NOT required (registration), but a live
 * one must be ACTIVE with login on (same 403 messages as farmerAppService.resolve). Sets res.locals.farmerUserId.
 */
async function farmerUserCheck(req: Request, res: Response, next: NextFunction) {
  const access = await loadAccess(req);
  if (!access.roles.some((r) => r.code === PROFILE_ROLE.farmer)) throw new ForbiddenError('This API is for farmers only');
  const f = await prisma.farmerProfile.findFirst({
    where: { userId: access.userId, deletedAt: null },
    select: { status: true, loginEnabled: true },
  });
  if (f && f.status !== 'ACTIVE') throw new ForbiddenError(`Your farmer account is ${f.status.toLowerCase()}`);
  if (f && !f.loginEnabled) throw new ForbiddenError('Login is turned off for your farmer account');
  res.locals.farmerUserId = access.userId;
  next();
}
export const farmerUser = [authenticate, farmerUserCheck] as const;
