import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, ForbiddenError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService } from '../files/files.service';
import {
  assignmentChanges,
  ENTITY as FARMER_ENTITY,
  FarmerAudit,
  fullName,
  lockAssignees,
  notifyNewFarmer,
  recordAssignments,
  splitFarmerName,
} from '../farmers/farmers.shared';
import { maskMobile } from '../content/content.progress';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { nextCode, selfAndAncestors, todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import { recipients } from '../support/support.recipients';
import { logger } from '../../utils/logger';
import { NUMBER_TAKEN } from './app-auth.accounts';
import { REGISTER_MESSAGE, type DistributorsQuery, type OfficersQuery, type RegisterInput } from './app-auth.validator';

/**
 * Farmer self-registration (Farmer App API F1.1–F1.3): the Officer / Distributor pickers and the registration
 * submit, which creates the farmer profile (source APP) for the signed-in FARMER user. Same order of work as
 * farmersService.create (assignee locks, assignment history, audit, NEW_FARMER notifications).
 */

/** Name of the hidden per-Taluka village used while a farmer's village is "Other" / not chosen (contract D6). */
export const OTHER_VILLAGE_PLACEHOLDER = '[Other village]';
const OTHER_VILLAGE_ENTITY = 'other_village';
const OTHER_VILLAGE_REQUESTED = 'OTHER_VILLAGE_REQUESTED';

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * The Taluka's placeholder village (level VILLAGE, inactive so it never shows in pickers), created on first use.
 * Serialised per Taluka with an advisory lock, so two registrations never race on the sibling-name unique index.
 */
export async function placeholderVillage(tx: Prisma.TransactionClient, talukaId: string, userId: string | null): Promise<string> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`other-village:${talukaId}`}::text))`;
  const found = await tx.location.findFirst({
    where: { parentId: talukaId, level: 'VILLAGE', name: OTHER_VILLAGE_PLACEHOLDER, deletedAt: null },
    select: { id: true },
  });
  if (found) return found.id;
  const v = await tx.location.create({
    data: {
      parentId: talukaId,
      level: 'VILLAGE',
      name: OTHER_VILLAGE_PLACEHOLDER,
      isActive: false,
      createdById: userId,
      updatedById: userId,
    },
    select: { id: true },
  });
  return v.id;
}

/** A live, active location of `level`, or null. */
async function liveLocation(id: string | null | undefined, level: string, db: Db = prisma) {
  if (!id) return null;
  const l = await db.location.findUnique({
    where: { id },
    select: { id: true, parentId: true, level: true, isActive: true, deletedAt: true },
  });
  return l && l.level === level && l.isActive && !l.deletedAt ? l : null;
}

function officerWhere(ancestors: string[], search?: string): Prisma.OfficerProfileWhereInput {
  return {
    deletedAt: null,
    status: 'ACTIVE',
    areas: { some: { locationId: { in: ancestors } } },
    ...(search
      ? { OR: [{ firstName: { contains: search, mode: 'insensitive' } }, { lastName: { contains: search, mode: 'insensitive' } }] }
      : {}),
  };
}

function distributorWhere(ancestors: string[], search?: string): Prisma.DistributorProfileWhereInput {
  return {
    deletedAt: null,
    accountStatus: 'ACTIVE',
    verificationStatus: 'APPROVED',
    tier: { canAddFarmers: true },
    areas: { some: { locationId: { in: ancestors } } },
    ...(search
      ? { OR: [{ ownerName: { contains: search, mode: 'insensitive' } }, { businessName: { contains: search, mode: 'insensitive' } }] }
      : {}),
  };
}

/** Ids of the Officers F1.1 lists for a District (every page). */
async function eligibleOfficerIds(districtId: string, db: Db = prisma) {
  const rows = await db.officerProfile.findMany({
    where: officerWhere(await selfAndAncestors(districtId, db as Prisma.TransactionClient)),
    select: { id: true },
  });
  return rows.map((r) => r.id);
}
/** Ids of the Distributors F1.2 lists for a Taluka (and village). */
async function eligibleDistributorIds(talukaId: string, villageId: string | null, db: Db = prisma) {
  const rows = await db.distributorProfile.findMany({
    where: distributorWhere(await selfAndAncestors(villageId ?? talukaId, db as Prisma.TransactionClient)),
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

const OFFICER_UNAVAILABLE = 'This Officer is not available for the selected District.';
const DISTRIBUTOR_UNAVAILABLE = 'This Distributor is not available for the selected Taluka.';

/** Officer / Distributor rules of F1.3 (422 details). `db` = the transaction for the re-check under locks. */
async function assigneeIssues(input: RegisterInput, db: Db = prisma): Promise<ErrorDetail[]> {
  const issues: ErrorDetail[] = [];
  const officers = await eligibleOfficerIds(input.districtId, db);
  if (input.officerId) {
    if (!officers.includes(input.officerId)) issues.push({ field: 'body.officerId', message: OFFICER_UNAVAILABLE });
  } else if (officers.length) issues.push({ field: 'body.officerId', message: 'Please select an Officer.' });
  const distributors = await eligibleDistributorIds(input.talukaId, input.villageId ?? null, db);
  if (input.distributorId) {
    if (!distributors.includes(input.distributorId)) issues.push({ field: 'body.distributorId', message: DISTRIBUTOR_UNAVAILABLE });
  } else if (distributors.length) issues.push({ field: 'body.distributorId', message: 'Please select a Distributor.' });
  return issues;
}

export const VILLAGE_REQUIRED = 'Select your village or enter its name';
const INDIA = { minLat: 6.5, maxLat: 37.6, minLng: 68.0, maxLng: 97.5 };

/** Field rules of F1.3 that need the database or settings (422 "Please correct the highlighted fields."). */
async function registrationIssues(input: RegisterInput): Promise<ErrorDetail[]> {
  const issues: ErrorDetail[] = [];
  const today = todayIst();
  if (input.dateOfBirth > today) issues.push({ field: 'body.dateOfBirth', message: 'Date of birth cannot be in the future.' });
  else {
    const min = await getSetting<number>('farmer.minAge');
    const latest = `${Number(today.slice(0, 4)) - min}${today.slice(4)}`;
    if (input.dateOfBirth > latest) issues.push({ field: 'body.dateOfBirth', message: `You must be at least ${min} years old.` });
  }
  const { latitude, longitude } = input.farmLocation;
  if (latitude < INDIA.minLat || latitude > INDIA.maxLat || longitude < INDIA.minLng || longitude > INDIA.maxLng)
    issues.push({ field: 'body.farmLocation.latitude', message: 'Please select the farm location on the map.' });

  const state = await liveLocation(input.stateId, 'STATE');
  if (!state) issues.push({ field: 'body.stateId', message: 'Choose a State from the list' });
  const district = await liveLocation(input.districtId, 'DISTRICT');
  const districtOk = !!district && !!state && (await selfAndAncestors(district.id)).includes(state.id);
  if (!districtOk) issues.push({ field: 'body.districtId', message: 'Choose a District in the selected State' });
  const taluka = await liveLocation(input.talukaId, 'TALUKA');
  const talukaOk =
    !!taluka && districtOk && (taluka.parentId === input.districtId || (await selfAndAncestors(taluka.id)).includes(input.districtId));
  if (!talukaOk) issues.push({ field: 'body.talukaId', message: 'Choose a Taluka in the selected District' });

  let villageOk = true;
  if (input.villageId) {
    const village = await liveLocation(input.villageId, 'VILLAGE');
    villageOk = !!village && talukaOk && village.parentId === input.talukaId;
    if (!villageOk) issues.push({ field: 'body.villageId', message: 'Choose a Village in the selected Taluka' });
    if (input.otherVillageName) issues.push({ field: 'body.otherVillageName', message: 'Choose a village or type its name, not both' });
  } else if (!input.otherVillageName) {
    // Q26: the village is compulsory (picked from the list or typed as "Other").
    issues.push({ field: 'body.villageId', message: VILLAGE_REQUIRED });
  } else if (talukaOk) {
    const same = await prisma.location.findFirst({
      where: {
        parentId: input.talukaId,
        level: 'VILLAGE',
        deletedAt: null,
        isActive: true,
        name: { equals: input.otherVillageName, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (same) issues.push({ field: 'body.otherVillageName', message: 'This village is in the list. Please select it.' });
  }
  if (districtOk && talukaOk && villageOk) issues.push(...(await assigneeIssues(input)));
  return issues;
}

/**
 * NEW_FARMER_ADMIN (Q112): a farmer registered in the Farmer App (F1.3). Same recipients as
 * FARMER_ASSIGNMENT_CHANGED_ADMIN: admins who can list AND open the farmer (OWN = its creator, here the farmer
 * itself, so only ALL-scope holders) and every Super Admin. Mobile masked; deep link FARMER { farmerId }.
 */
async function notifyAdminsOfNewFarmer(
  f: {
    id: string;
    code: string;
    firstName: string;
    lastName: string | null;
    mobile: string;
    villageId: string;
    createdById: string | null;
  },
  otherVillageName: string | null,
) {
  const userIds = await recipients(['farmers:list', 'farmers:view'], prisma, { ownerId: f.createdById });
  if (!userIds.length) return;
  const village = await prisma.location.findUnique({ where: { id: f.villageId }, select: { name: true, parentId: true } });
  const path = village?.parentId ? await selfAndAncestors(village.parentId) : [];
  const district = path.length
    ? await prisma.location.findFirst({ where: { id: { in: path }, level: 'DISTRICT' }, select: { name: true } })
    : null;
  await notify({
    template: 'NEW_FARMER_ADMIN',
    userIds,
    vars: {
      farmerName: fullName(f),
      farmerCode: f.code,
      mobile: maskMobile(f.mobile),
      village: otherVillageName ?? (village && village.name !== OTHER_VILLAGE_PLACEHOLDER ? village.name : 'Other'),
      district: district?.name ?? '-',
    },
    deepLink: { screen: 'FARMER', params: { farmerId: f.id } },
  });
}

export interface Registered {
  farmerId: string;
  farmerCode: string;
  assignmentStatus: 'ASSIGNED' | 'UNASSIGNED';
  nextScreen: 'DASHBOARD';
}
const registered = (f: { id: string; code: string; officerId: string | null; distributorId: string | null }): Registered => ({
  farmerId: f.id,
  farmerCode: f.code,
  assignmentStatus: f.officerId && f.distributorId ? 'ASSIGNED' : 'UNASSIGNED',
  nextScreen: 'DASHBOARD',
});

export const registrationService = {
  /** F1.1: ACTIVE Officers whose Districts cover the District (officers with no areas are not listed). */
  async officers(q: OfficersQuery) {
    if (!(await liveLocation(q.districtId, 'DISTRICT')))
      throw new ValidationError([{ field: 'query.districtId', message: 'Choose a District from the list' }]);
    const where = officerWhere(await selfAndAncestors(q.districtId), q.search);
    const [rows, total, showContact] = await Promise.all([
      prisma.officerProfile.findMany({
        where,
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
        select: { id: true, firstName: true, lastName: true, mobile: true },
        ...paging(q.page, q.limit),
      }),
      prisma.officerProfile.count({ where }),
      getSetting<boolean>('farmer.showOfficerContact'),
    ]);
    return paginated(
      rows.map((o) => ({ id: o.id, name: fullName(o), officialContact: showContact ? `+91${o.mobile}` : null })),
      total,
      q.page,
      q.limit,
    );
  },

  /** F1.2: ACTIVE, approved Distributors at a tier that may have farmers, covering the Taluka (or the chosen Village). */
  async distributors(q: DistributorsQuery) {
    const taluka = await liveLocation(q.talukaId, 'TALUKA');
    if (!taluka) throw new ValidationError([{ field: 'query.talukaId', message: 'Choose a Taluka from the list' }]);
    if (q.villageId) {
      const v = await liveLocation(q.villageId, 'VILLAGE');
      if (!v || v.parentId !== q.talukaId)
        throw new ValidationError([{ field: 'query.villageId', message: 'Choose a Village in the selected Taluka' }]);
    }
    const where = distributorWhere(await selfAndAncestors(q.villageId ?? q.talukaId), q.search);
    const [rows, total] = await Promise.all([
      prisma.distributorProfile.findMany({
        where,
        orderBy: [{ ownerName: 'asc' }, { businessName: 'asc' }, { id: 'asc' }],
        select: { id: true, ownerName: true, businessName: true, village: { select: { name: true } } },
        ...paging(q.page, q.limit),
      }),
      prisma.distributorProfile.count({ where }),
    ]);
    return paginated(
      rows.map((d) => ({ id: d.id, name: d.ownerName, firmName: d.businessName, town: d.village?.name ?? null })),
      total,
      q.page,
      q.limit,
    );
  },

  /**
   * F1.3: creates the caller's farmer profile (source APP, ACTIVE, consent now). Already registered: returns the
   * existing profile (201). The mobile is the one the caller logged in with (sct_app_accounts).
   */
  async register(
    access: AccessContext,
    input: RegisterInput,
    ctx: { acceptLanguage: string | null; client: ClientInfo },
  ): Promise<Registered> {
    const userId = access.userId;
    const existing = await prisma.farmerProfile.findFirst({ where: { userId, deletedAt: null } });
    if (existing) return registered(existing);
    const account = await prisma.appAccount.findUnique({ where: { app_userId: { app: 'FARMER', userId } } });
    if (!account) throw new ForbiddenError('Please log in again with your mobile number.');
    const mobile = account.mobile;
    const assertMobileFree = async (db: Db) => {
      const [farmer, officer] = await Promise.all([
        db.farmerProfile.findFirst({ where: { mobile, deletedAt: null }, select: { id: true } }),
        db.officerProfile.findFirst({ where: { mobile, deletedAt: null }, select: { id: true } }),
      ]);
      if (farmer || officer) throw new ConflictError(NUMBER_TAKEN);
    };
    await assertMobileFree(prisma);
    const issues = await registrationIssues(input);
    if (issues.length) throw new ValidationError(issues, REGISTER_MESSAGE);

    const { firstName, lastName } = splitFarmerName(input.farmerName);
    const language = account.language ?? ctx.acceptLanguage ?? null;
    const now = new Date();

    const f = await afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          // One registration per user at a time (double submit): the second one returns the first's profile.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`farmer-register:${userId}`}::text))`;
          const again = await tx.farmerProfile.findFirst({ where: { userId, deletedAt: null } });
          if (again) return { farmer: again, isNew: false };
          await assertMobileFree(tx);
          const officerId = input.officerId ?? null;
          const distributorId = input.distributorId ?? null;
          // Re-checked under the locks: a concurrent officer deactivation / distributor change cannot slip in.
          await lockAssignees(tx, { officerId, distributorId });
          const late = await assigneeIssues(input, tx);
          if (late.length) throw new ValidationError(late, REGISTER_MESSAGE);
          const villageId = input.villageId ?? (await placeholderVillage(tx, input.talukaId, userId));
          const created = await tx.farmerProfile.create({
            data: {
              code: await nextCode('farmer', tx),
              userId,
              firstName,
              lastName,
              mobile,
              dateOfBirth: new Date(`${input.dateOfBirth}T00:00:00Z`),
              villageId,
              officerId,
              distributorId,
              farmLatitude: input.farmLocation.latitude,
              farmLongitude: input.farmLocation.longitude,
              farmAddress: input.farmLocation.address ?? null,
              address: input.addressLandmark ?? null,
              photoKey: input.photoFileKey ?? null,
              whatsappConfirmed: input.isWhatsappNumber,
              whatsappConfirmedAt: now,
              consentAt: now,
              language,
              source: 'APP',
              status: 'ACTIVE',
              loginEnabled: true,
              createdById: userId,
              updatedById: userId,
            },
          });
          if (input.photoFileKey)
            await filesService.attach(access, [input.photoFileKey], ['FARMER_PHOTO'], { type: FARMER_ENTITY, id: created.id }, tx);
          if (input.otherVillageName) {
            const r = await tx.otherVillageRequest.create({
              data: {
                talukaId: input.talukaId,
                name: input.otherVillageName,
                farmerId: created.id,
                requestedById: userId,
                note: 'Typed by the farmer at registration',
              },
            });
            await auditService.log(
              {
                actorId: userId,
                action: OTHER_VILLAGE_REQUESTED,
                entityType: OTHER_VILLAGE_ENTITY,
                entityId: r.id,
                newValues: { talukaId: input.talukaId, name: input.otherVillageName, farmerId: created.id },
                client: ctx.client,
              },
              tx,
            );
          }
          await recordAssignments(
            tx,
            assignmentChanges({ officerId: null, distributorId: null }, created).map((c) => ({ ...c, farmerId: created.id })),
            { source: 'CREATE', changedById: userId },
          );
          await auditService.log(
            {
              actorId: userId,
              action: FarmerAudit.CREATED,
              entityType: FARMER_ENTITY,
              entityId: created.id,
              newValues: { code: created.code, mobile, villageId, officerId, distributorId, source: 'APP' },
              client: ctx.client,
            },
            tx,
          );
          await notifyNewFarmer(tx, created, { officerId, distributorId });
          await tx.user.update({ where: { id: userId }, data: { firstName, lastName } });
          return { farmer: created, isNew: true };
        },
        { timeout: 20_000 },
      ),
    );
    // Q112: the Admin Panel hears about every self-registration, after the commit and never failing it.
    if (f.isNew)
      await afterCommitPushes(() => notifyAdminsOfNewFarmer(f.farmer, input.otherVillageName ?? null)).catch((err: unknown) =>
        logger.warn({ err, farmerId: f.farmer.id }, 'NEW_FARMER_ADMIN notification failed (registration kept)'),
      );
    return registered(f.farmer);
  },
};
