import type { FarmerProfile, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { istNow, once } from '../../jobs/dailyJobs';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import { logger } from '../../utils/logger';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { OTHER_VILLAGE_PLACEHOLDER, placeholderVillage } from '../app-auth/registration.service';
import { geocoder } from '../common-app/common-app.geocode';
import { maskMobile } from '../content/content.progress';
import { assertDistributor, assertOfficer } from '../farmers/farmers.service';
import {
  assignmentChanges,
  ENTITY,
  FarmerAudit,
  fullName,
  lockAssignees,
  lockFarmer,
  notifyNewFarmer,
  recordAssignments,
  splitFarmerName,
  type AssignmentChange,
} from '../farmers/farmers.shared';
import { filesService, signedDownloadUrl } from '../files/files.service';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { OtherVillageAudit } from '../other-villages/other-villages.service';
import { selfAndAncestors, todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import { recipients } from '../support/support.recipients';
import { educationService } from './education.service';
import type { OwnFarmer } from './farmer-app.service';
import { fileKeyIssues, PROFILE_CHANGED, VIA, day, asDate } from './profile.shared';
import type {
  ChangeDistributorInput,
  ChangeOfficerInput,
  FarmerProfileUpdateInput,
  FarmLocationInput,
  LanguageInput,
  PageQuery,
  PhotoInput,
} from './profile.validator';

/**
 * Farmer App API group "profile": the farmer's own profile (F2.1–F2.7) and My Videos (F2.11). Role-based (FARMER,
 * own live ACTIVE profile, see farmer-app.guard). Never returns private notes, ranking, repeated-complaint, priority
 * or status-reason data. Profile changes are audited as FARMER_UPDATED with `via: 'FARMER_APP'`, so they appear in
 * the farmer's Activity History as "Profile updated".
 */

const OFFICER_MESSAGE = 'Please select an Officer for your District.';
const DISTRIBUTOR_MESSAGE = 'Please select a Distributor for your Taluka.';
/** Reverse geocoding of a farm pin sent without an address is best-effort: never longer than this. */
const GEOCODE_WAIT_MS = 5000;

type Db = Prisma.TransactionClient;
type Level = 'STATE' | 'DISTRICT' | 'TALUKA' | 'VILLAGE';
type Loc = { id: string; name: string; level: string; isActive: boolean; parentId: string | null };

const named = (l: Loc | undefined) => (l ? { id: l.id, name: l.name } : null);
const isPlaceholder = (l: Loc | undefined) => !!l && l.level === 'VILLAGE' && !l.isActive && l.name === OTHER_VILLAGE_PLACEHOLDER;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

async function loadFarmer(id: string, db: Db = prisma) {
  const f = await db.farmerProfile.findFirst({ where: { id, deletedAt: null } });
  if (!f) throw new NotFoundError('Farmer');
  return f;
}

/** State / District / Taluka / Village of a village (Division skipped), by level. */
async function chainOf(villageId: string, db: Db = prisma) {
  const ids = await selfAndAncestors(villageId, db);
  const rows = await db.location.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, level: true, isActive: true, parentId: true },
  });
  const by = (level: Level) => rows.find((r) => r.level === level);
  return { state: by('STATE'), district: by('DISTRICT'), taluka: by('TALUKA'), village: by('VILLAGE') };
}

/** The Taluka's hidden "Other village" placeholder (registration D6), if it exists yet. */
async function findPlaceholder(talukaId: string, db: Db = prisma) {
  return db.location.findFirst({
    where: { parentId: talukaId, level: 'VILLAGE', name: OTHER_VILLAGE_PLACEHOLDER, deletedAt: null },
    select: { id: true },
  });
}

/** Address of a farm pin (Common C13 geocoder), or null on any failure / timeout. Never fails the request. */
async function reverseAddress(lat: number, lng: number, lang: string | null) {
  try {
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), GEOCODE_WAIT_MS).unref());
    const r = await Promise.race([geocoder().reverse(lat, lng, lang ?? undefined), timeout]);
    return r?.address?.slice(0, 300) ?? null;
  } catch (err) {
    logger.warn({ err }, 'Farm pin reverse geocoding failed (address kept empty)');
    return null;
  }
}

// ── Eligibility (same predicate as registration F1.1 / F1.2) ─────────────────
/** Officers / Distributors the app would list for a location (village, or the Taluka of an "Other" village). */
async function eligibleCount(kind: 'OFFICER' | 'DISTRIBUTOR', locationId: string) {
  const up = await selfAndAncestors(locationId);
  const areas = { some: { locationId: { in: up } } };
  return kind === 'OFFICER'
    ? prisma.officerProfile.count({ where: { deletedAt: null, status: 'ACTIVE', areas } })
    : prisma.distributorProfile.count({
        where: { deletedAt: null, accountStatus: 'ACTIVE', verificationStatus: 'APPROVED', tier: { canAddFarmers: true }, areas },
      });
}

/** null when the Officer may be chosen for `locationId`; else the 422 detail. */
async function officerIssue(officerId: string, locationId: string, db: Db = prisma): Promise<ErrorDetail | null> {
  const issue = { field: 'body.officerId', message: OFFICER_MESSAGE };
  try {
    await assertOfficer(officerId, locationId, db);
  } catch (err) {
    if (err instanceof BadRequestError) return issue;
    throw err;
  }
  // An Officer without Associated Districts is never selectable in the app.
  return (await db.officerArea.count({ where: { officerId } })) ? null : issue;
}
async function distributorIssue(distributorId: string, locationId: string, db: Db = prisma): Promise<ErrorDetail | null> {
  const issue = { field: 'body.distributorId', message: DISTRIBUTOR_MESSAGE };
  try {
    await assertDistributor(distributorId, locationId, db);
  } catch (err) {
    if (err instanceof BadRequestError) return issue;
    throw err;
  }
  const d = await db.distributorProfile.findUnique({ where: { id: distributorId }, select: { verificationStatus: true } });
  return d?.verificationStatus === 'APPROVED' ? null : issue;
}
const fail = (issues: (ErrorDetail | null)[]) => {
  const list = issues.filter((x): x is ErrorDetail => !!x);
  if (list.length) throw new ValidationError(list);
};

// ── DTO pieces ──────────────────────────────────────────────────────────────
async function officerDto(officerId: string | null, db: Db = prisma) {
  if (!officerId) return null;
  const o = await db.officerProfile.findUnique({
    where: { id: officerId },
    select: { id: true, firstName: true, lastName: true, mobile: true },
  });
  if (!o) return null;
  const show = await getSetting<boolean>('farmer.showOfficerContact');
  return { id: o.id, name: fullName(o), officialContact: show ? `+91${o.mobile}` : null };
}
async function distributorRow(distributorId: string | null, db: Db = prisma) {
  if (!distributorId) return null;
  return db.distributorProfile.findUnique({
    where: { id: distributorId },
    select: {
      id: true,
      code: true,
      ownerName: true,
      businessName: true,
      mobile: true,
      addressLine: true,
      pinCode: true,
      village: { select: { name: true } },
    },
  });
}

/** "Name (CODE)" of an Officer / Distributor for the admin notice, or 'None'. */
async function assigneeLabel(kind: AssignmentChange['kind'], id: string | null, db: Db) {
  if (!id) return 'None';
  if (kind === 'OFFICER') {
    const o = await db.officerProfile.findUnique({ where: { id }, select: { code: true, firstName: true, lastName: true } });
    return o ? `${fullName(o)} (${o.code})` : 'None';
  }
  const d = await db.distributorProfile.findUnique({ where: { id }, select: { code: true, businessName: true } });
  return d ? `${d.businessName} (${d.code})` : 'None';
}

/**
 * FARMER_ASSIGNMENT_CHANGED_ADMIN, one per change: admins who can list AND open the farmer (OWN = its creator) and
 * every Super Admin. Deep link FARMER { farmerId }.
 */
async function notifyAdmins(tx: Db, f: FarmerProfile, moves: AssignmentChange[]) {
  if (!moves.length) return;
  const userIds = await recipients(['farmers:list', 'farmers:view'], tx, { ownerId: f.createdById });
  if (!userIds.length) return;
  for (const m of moves) {
    await notify(
      {
        template: 'FARMER_ASSIGNMENT_CHANGED_ADMIN',
        userIds,
        vars: {
          farmerName: fullName(f),
          farmerCode: f.code,
          kind: m.kind === 'OFFICER' ? 'Officer' : 'Distributor',
          fromName: await assigneeLabel(m.kind, m.fromId, tx),
          toName: await assigneeLabel(m.kind, m.toId, tx),
        },
        deepLink: { screen: 'FARMER', params: { farmerId: f.id } },
      },
      tx,
    );
  }
}

/** The farmer's Scheduled visit request (cancelled by the assignment hook when the Distributor changes). */
async function scheduledVisitId(tx: Db, farmerId: string) {
  const v = await tx.farmVisitRequest.findFirst({ where: { farmerId, status: 'SCHEDULED' }, select: { id: true } });
  return v?.id ?? null;
}

/** Officer / Distributor change in its own transaction (F2.5 / F2.6), audited as REASSIGNED. */
async function reassign(me: OwnFarmer, kind: 'OFFICER' | 'DISTRIBUTOR', toId: string, client: ClientInfo) {
  const f = await loadFarmer(me.id);
  const fromId = kind === 'OFFICER' ? f.officerId : f.distributorId;
  if (toId === fromId)
    throw new ConflictError(
      kind === 'OFFICER' ? 'This Officer is already assigned to you.' : 'This Distributor is already assigned to you.',
    );
  const check = (db: Db) => (kind === 'OFFICER' ? officerIssue(toId, f.villageId, db) : distributorIssue(toId, f.villageId, db));
  fail([await check(prisma)]);
  const key = kind === 'OFFICER' ? 'officerId' : 'distributorId';
  const to = kind === 'OFFICER' ? { officerId: toId } : { distributorId: toId };
  return afterCommitPushes(() =>
    prisma.$transaction(async (tx) => {
      // Lock order: Officer / Distributor, then the farmer (farmers.shared).
      await lockAssignees(tx, to);
      await lockFarmer(tx, f.id, f.updatedAt, undefined, PROFILE_CHANGED);
      fail([await check(tx)]);
      const cancelledVisitId = kind === 'DISTRIBUTOR' && fromId ? await scheduledVisitId(tx, f.id) : null;
      const updated = await tx.farmerProfile.update({ where: { id: f.id }, data: { ...to, updatedById: me.userId } });
      const moves = assignmentChanges(f, to);
      await recordAssignments(
        tx,
        moves.map((m) => ({ ...m, farmerId: f.id })),
        { source: 'FARMER_APP', changedById: me.userId },
      );
      await auditService.log(
        {
          actorId: me.userId,
          action: FarmerAudit.REASSIGNED,
          entityType: ENTITY,
          entityId: f.id,
          oldValues: { [key]: fromId },
          newValues: { [key]: toId, source: VIA },
          client,
        },
        tx,
      );
      await notifyNewFarmer(tx, updated, to);
      await notifyAdmins(tx, updated, moves);
      return { updated, cancelledVisitId };
    }),
  );
}

/**
 * Birthday rule (F2.2): the DOB moved onto today (IST) after the day's birthday job already ran → the wish goes
 * out now, once. Before the send time (or before the job ran) the daily job sends it.
 */
async function birthdayNow(me: OwnFarmer, firstName: string, oldDob: string | null, newDob: string) {
  const now = istNow();
  const md = (d: string | null) => (d ? d.slice(5) : null);
  if (md(newDob) !== now.date.slice(5) || md(oldDob) === md(newDob)) return;
  if (now.hhmm < (await getSetting<string>('birthday.farmerSendTime'))) return;
  if (!(await prisma.jobRun.findUnique({ where: { key: `birthday-farmer:${now.date}` } }))) return;
  try {
    await once(`birthday-farmer-now:${now.date}:${me.id}`, () =>
      notify({ template: 'BIRTHDAY_FARMER', userIds: [me.userId], vars: { name: firstName } }),
    );
  } catch (err) {
    logger.warn({ err, farmerId: me.id }, 'Birthday wish after a DOB change failed');
  }
}

export const farmerProfileService = {
  /** F2.1 – the farmer's own profile. */
  async get(me: OwnFarmer, base: string) {
    const f = await loadFarmer(me.id);
    const [chain, other, officer, d, summary] = await Promise.all([
      chainOf(f.villageId),
      prisma.otherVillageRequest.findFirst({
        where: { farmerId: f.id, status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        select: { name: true },
      }),
      officerDto(f.officerId),
      distributorRow(f.distributorId),
      educationService.summary(me),
    ]);
    // Same counts as F3.1 (education summary): live mandatory items of the current version.
    const edu = {
      videosCompleted: summary.completedVideos,
      videosPending: summary.pendingVideos,
      articlesRead: summary.readArticles,
      articlesPending: summary.pendingArticles,
    };
    const hasPin = f.farmLatitude !== null && f.farmLongitude !== null;
    return {
      farmerId: f.id,
      farmerCode: f.code,
      farmerName: fullName(f),
      dateOfBirth: day(f.dateOfBirth),
      mobileMasked: maskMobile(f.mobile),
      isWhatsappNumber: f.whatsappConfirmed,
      photoUrl: f.photoKey ? signedDownloadUrl(f.photoKey, base) : null,
      language: (f.language as 'mr' | 'hi' | 'en' | null) ?? null,
      country: { id: 'IN', name: 'India' },
      state: named(chain.state),
      district: named(chain.district),
      taluka: named(chain.taluka),
      village: isPlaceholder(chain.village) ? null : named(chain.village),
      otherVillageName: other?.name ?? null,
      addressLandmark: f.address,
      farmLocation: hasPin ? { latitude: Number(f.farmLatitude), longitude: Number(f.farmLongitude), address: f.farmAddress } : null,
      officer,
      distributor: d
        ? {
            id: d.id,
            name: d.ownerName,
            firmName: d.businessName,
            phone: `+91${d.mobile}`,
            address: [d.addressLine, d.village?.name, d.pinCode].filter(Boolean).join(', ') || null,
          }
        : null,
      education: edu,
      assignmentStatus: f.officerId && f.distributorId ? ('ASSIGNED' as const) : ('UNASSIGNED' as const),
      registeredAt: f.createdAt,
    };
  },

  /** F2.2 – edit profile (name, DOB, WhatsApp, location, landmark; Officer / Distributor on a District / Taluka change). */
  async update(access: AccessContext, me: OwnFarmer, input: FarmerProfileUpdateInput, client: ClientInfo) {
    const f = await loadFarmer(me.id);
    const cur = await chainOf(f.villageId);

    // 1. Location chain (the farmer's current locations are accepted even when inactive since).
    const ids = [input.stateId, input.districtId, input.talukaId, input.villageId].filter((x): x is string => !!x);
    const rows = await prisma.location.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: { id: true, level: true, isActive: true, parentId: true, name: true },
    });
    const live = (id: string | null | undefined, level: Level, current?: Loc) => {
      const l = rows.find((r) => r.id === id);
      return l && l.level === level && (l.isActive || l.id === current?.id) ? l : null;
    };
    const issues: ErrorDetail[] = [];
    if (!live(input.stateId, 'STATE', cur.state)) issues.push({ field: 'body.stateId', message: 'Choose a State from the list.' });
    if (!live(input.districtId, 'DISTRICT', cur.district) || !(await selfAndAncestors(input.districtId)).includes(input.stateId))
      issues.push({ field: 'body.districtId', message: 'Choose a District from the list.' });
    if (!live(input.talukaId, 'TALUKA', cur.taluka) || !(await selfAndAncestors(input.talukaId)).includes(input.districtId))
      issues.push({ field: 'body.talukaId', message: 'Choose a Taluka from the list.' });
    const village = input.villageId ? live(input.villageId, 'VILLAGE', cur.village) : null;
    if (input.villageId && (!village || village.parentId !== input.talukaId || isPlaceholder(village)))
      issues.push({ field: 'body.villageId', message: 'Choose a Village from the list.' });
    const otherName = input.villageId ? null : (input.otherVillageName ?? null);
    if (otherName) {
      const listed = await prisma.location.findFirst({
        where: {
          parentId: input.talukaId,
          level: 'VILLAGE',
          deletedAt: null,
          isActive: true,
          name: { equals: otherName, mode: 'insensitive' },
        },
        select: { id: true },
      });
      if (listed) issues.push({ field: 'body.otherVillageName', message: 'This village is in the list. Please select it.' });
    }
    // Age (setting farmer.minAge), only when the date changes.
    const oldDob = day(f.dateOfBirth);
    if (input.dateOfBirth !== oldDob) {
      const min = await getSetting<number>('farmer.minAge');
      const today = todayIst();
      if (input.dateOfBirth > `${Number(today.slice(0, 4)) - min}${today.slice(4)}`)
        issues.push({ field: 'body.dateOfBirth', message: `You must be at least ${min} years old.` });
    }
    fail(issues);

    // 2–5. Officer / Distributor. Village-only change (same Taluka): both are kept without a coverage re-check.
    const districtChanged = input.districtId !== cur.district?.id;
    const talukaChanged = input.talukaId !== cur.taluka?.id;
    const target = input.villageId ?? input.talukaId; // "Other" village → coverage of the Taluka
    let officerId = f.officerId;
    let distributorId = f.distributorId;
    let checkOfficer = false;
    let checkDistributor = false;
    const sel: (ErrorDetail | null)[] = [];
    const officerMissing = { field: 'body.officerId', message: OFFICER_MESSAGE };
    const distributorMissing = { field: 'body.distributorId', message: DISTRIBUTOR_MESSAGE };
    if (districtChanged || (input.officerId !== undefined && input.officerId !== f.officerId)) {
      if (input.officerId === undefined) sel.push(officerMissing);
      else if (input.officerId === null) {
        if (!districtChanged || (await eligibleCount('OFFICER', target))) sel.push(officerMissing);
        else officerId = null;
      } else {
        officerId = input.officerId;
        checkOfficer = true;
        sel.push(await officerIssue(officerId, target));
      }
    }
    if (talukaChanged || (input.distributorId !== undefined && input.distributorId !== f.distributorId)) {
      if (input.distributorId === undefined) sel.push(distributorMissing);
      else if (input.distributorId === null) {
        if (!talukaChanged || (await eligibleCount('DISTRIBUTOR', target))) sel.push(distributorMissing);
        else distributorId = null;
      } else {
        distributorId = input.distributorId;
        checkDistributor = true;
        sel.push(await distributorIssue(distributorId, target));
      }
    }
    fail(sel);

    // 6. "Other" village: the Taluka's placeholder village + a pending OtherVillageRequest for the typed name.
    const placeholder = otherName ? await findPlaceholder(input.talukaId) : null;
    const NEW_PLACEHOLDER = '00000000-0000-0000-0000-000000000000';
    const villageId = input.villageId ?? placeholder?.id ?? NEW_PLACEHOLDER;
    const pending = await prisma.otherVillageRequest.findMany({
      where: { farmerId: f.id, status: 'PENDING' },
      select: { id: true, talukaId: true, name: true },
    });
    const keep = otherName
      ? pending.find((r) => r.talukaId === input.talukaId && r.name.toLowerCase() === otherName.toLowerCase())
      : undefined;
    const otherChanged = otherName ? !keep : pending.length > 0;

    // 7–9. Name split, WhatsApp date, diff.
    const data = {
      ...splitFarmerName(input.farmerName),
      dateOfBirth: asDate(input.dateOfBirth)!,
      villageId,
      officerId,
      distributorId,
      ...(input.isWhatsappNumber !== undefined ? { whatsappConfirmed: input.isWhatsappNumber } : {}),
      ...(input.addressLandmark !== undefined ? { address: input.addressLandmark } : {}),
    };
    const change = diff(f as unknown as Record<string, unknown>, data as Record<string, unknown>);
    const moves = assignmentChanges(f, { officerId, distributorId });
    const none = { farmerId: f.id, officerChanged: false, distributorChanged: false, cancelledVisitId: null as string | null };
    if (!change.changed && !otherChanged) return none;

    const result = await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        await lockAssignees(tx, { officerId: checkOfficer ? officerId : null, distributorId: checkDistributor ? distributorId : null });
        await lockFarmer(tx, f.id, f.updatedAt, undefined, PROFILE_CHANGED);
        fail([
          checkOfficer && officerId ? await officerIssue(officerId, target, tx) : null,
          checkDistributor && distributorId ? await distributorIssue(distributorId, target, tx) : null,
        ]);
        const finalVillageId = villageId === NEW_PLACEHOLDER ? await placeholderVillage(tx, input.talukaId, me.userId) : villageId;
        const distributorMove = moves.find((m) => m.kind === 'DISTRIBUTOR');
        const cancelledVisitId = distributorMove?.fromId ? await scheduledVisitId(tx, f.id) : null;
        const whatsapp =
          input.isWhatsappNumber !== undefined && input.isWhatsappNumber !== f.whatsappConfirmed ? { whatsappConfirmedAt: new Date() } : {};
        const updated = await tx.farmerProfile.update({
          where: { id: f.id },
          data: { ...data, villageId: finalVillageId, ...whatsapp, updatedById: me.userId },
        });

        // Other village requests: the typed one waits for this farmer; any other pending one no longer moves them.
        let requestId = keep?.id ?? null;
        if (otherName && !keep) {
          const shared = await tx.otherVillageRequest.findFirst({
            where: { talukaId: input.talukaId, status: 'PENDING', farmerId: null, name: { equals: otherName, mode: 'insensitive' } },
            select: { id: true },
          });
          if (shared) {
            requestId = shared.id;
            await tx.otherVillageRequest.update({ where: { id: shared.id }, data: { farmerId: f.id } });
          } else {
            const r = await tx.otherVillageRequest.create({
              data: {
                talukaId: input.talukaId,
                name: otherName,
                farmerId: f.id,
                requestedById: me.userId,
                note: 'Typed by the farmer in Edit Profile',
              },
            });
            requestId = r.id;
            await auditService.log(
              {
                actorId: me.userId,
                action: OtherVillageAudit.REQUESTED,
                entityType: 'other_village',
                entityId: r.id,
                newValues: { talukaId: r.talukaId, name: r.name, via: VIA },
                client,
              },
              tx,
            );
          }
        }
        await tx.otherVillageRequest.updateMany({
          where: { farmerId: f.id, status: 'PENDING', ...(requestId ? { id: { not: requestId } } : {}) },
          data: { farmerId: null },
        });

        await recordAssignments(
          tx,
          moves.map((m) => ({ ...m, farmerId: f.id })),
          { source: 'FARMER_APP', changedById: me.userId },
        );
        const audit = diff(
          {
            ...f,
            dateOfBirth: oldDob,
          } as unknown as Record<string, unknown>,
          { ...data, villageId: finalVillageId, dateOfBirth: input.dateOfBirth } as Record<string, unknown>,
        );
        await auditService.log(
          {
            actorId: me.userId,
            action: FarmerAudit.UPDATED,
            entityType: ENTITY,
            entityId: f.id,
            oldValues: audit.oldValues,
            newValues: { ...audit.newValues, ...(otherName ? { otherVillageName: otherName } : {}), via: VIA },
            client,
          },
          tx,
        );
        await notifyNewFarmer(tx, updated, {
          officerId: moves.find((m) => m.kind === 'OFFICER')?.toId,
          distributorId: distributorMove?.toId,
        });
        await notifyAdmins(tx, updated, moves);
        return { farmerId: f.id, cancelledVisitId };
      }),
    );
    if (input.dateOfBirth !== oldDob) await birthdayNow(me, data.firstName, oldDob, input.dateOfBirth);
    return {
      farmerId: result.farmerId,
      officerChanged: moves.some((m) => m.kind === 'OFFICER'),
      distributorChanged: moves.some((m) => m.kind === 'DISTRIBUTOR'),
      cancelledVisitId: result.cancelledVisitId,
    };
  },

  /** F2.3 – replace the profile photo (any number of times; old files kept as history). */
  async photo(access: AccessContext, me: OwnFarmer, input: PhotoInput, base: string, client: ClientInfo) {
    fail(await fileKeyIssues(access, [input.photoFileKey], 'FARMER_PHOTO', 'body.photoFileKey', true));
    const f = await loadFarmer(me.id);
    await prisma.$transaction(async (tx) => {
      await lockFarmer(tx, f.id, f.updatedAt, undefined, PROFILE_CHANGED);
      await filesService.attach(access, [input.photoFileKey], ['FARMER_PHOTO'], { type: ENTITY, id: f.id }, tx);
      await tx.farmerProfile.update({ where: { id: f.id }, data: { photoKey: input.photoFileKey, updatedById: me.userId } });
      await auditService.log(
        {
          actorId: me.userId,
          action: FarmerAudit.UPDATED,
          entityType: ENTITY,
          entityId: f.id,
          oldValues: { photoKey: f.photoKey },
          newValues: { photoKey: input.photoFileKey, via: VIA },
          client,
        },
        tx,
      );
    });
    return { photoUrl: signedDownloadUrl(input.photoFileKey, base) };
  },

  /** F2.4 – farm pin (India only), rounded to 6 decimals. address null → server reverse geocoding (best-effort, else null). */
  async farmLocation(me: OwnFarmer, input: FarmLocationInput, client: ClientInfo) {
    const f = await loadFarmer(me.id);
    const lat = round6(input.latitude);
    const lng = round6(input.longitude);
    // address null (the app's C13 call failed): the server tries once, best-effort.
    const farmAddress = input.address ?? (await reverseAddress(lat, lng, f.language));
    const data = { farmLatitude: lat, farmLongitude: lng, farmAddress };
    const before = {
      farmLatitude: f.farmLatitude === null ? null : Number(f.farmLatitude),
      farmLongitude: f.farmLongitude === null ? null : Number(f.farmLongitude),
      farmAddress: f.farmAddress,
    };
    const change = diff(before as Record<string, unknown>, data);
    if (change.changed) {
      await prisma.$transaction(async (tx) => {
        await lockFarmer(tx, f.id, f.updatedAt, undefined, PROFILE_CHANGED);
        await tx.farmerProfile.update({ where: { id: f.id }, data: { ...data, updatedById: me.userId } });
        await auditService.log(
          {
            actorId: me.userId,
            action: FarmerAudit.UPDATED,
            entityType: ENTITY,
            entityId: f.id,
            oldValues: change.oldValues,
            newValues: { ...change.newValues, via: VIA },
            client,
          },
          tx,
        );
      });
    }
    return { farmLocation: { latitude: data.farmLatitude, longitude: data.farmLongitude, address: data.farmAddress } };
  },

  /** F2.5 – change Officer (must cover the profile village; Taluka for an "Other" village). */
  async changeOfficer(me: OwnFarmer, input: ChangeOfficerInput, client: ClientInfo) {
    await reassign(me, 'OFFICER', input.officerId, client);
    return { officer: await officerDto(input.officerId) };
  },

  /** F2.6 – change Distributor (ACTIVE, Verified, tier may add farmers, covers the village); cancels a Scheduled visit. */
  async changeDistributor(me: OwnFarmer, input: ChangeDistributorInput, client: ClientInfo) {
    const { cancelledVisitId } = await reassign(me, 'DISTRIBUTOR', input.distributorId, client);
    const d = (await distributorRow(input.distributorId))!;
    return { distributor: { id: d.id, name: d.ownerName, firmName: d.businessName }, cancelledVisitId };
  },

  /** F2.7 – app language (no logout). */
  async language(me: OwnFarmer, input: LanguageInput, client: ClientInfo) {
    const f = await loadFarmer(me.id);
    if (f.language !== input.language) {
      await prisma.$transaction(async (tx) => {
        await lockFarmer(tx, f.id, f.updatedAt, undefined, PROFILE_CHANGED);
        await tx.farmerProfile.update({ where: { id: f.id }, data: { language: input.language, updatedById: me.userId } });
        await auditService.log(
          {
            actorId: me.userId,
            action: FarmerAudit.UPDATED,
            entityType: ENTITY,
            entityId: f.id,
            oldValues: { language: f.language },
            newValues: { language: input.language, via: VIA },
            client,
          },
          tx,
        );
      });
    }
    return { language: input.language };
  },

  /** F2.11 – videos the admins added for this farmer, newest first. */
  async myVideos(me: OwnFarmer, q: PageQuery) {
    const where = { farmerId: me.id, deletedAt: null };
    const [rows, total] = await Promise.all([
      prisma.farmerVideo.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...paging(q.page, q.limit) }),
      prisma.farmerVideo.count({ where }),
    ]);
    return paginated(
      rows.map((v) => ({ id: v.id, title: v.title, youtubeUrl: v.url, thumbnailUrl: v.thumbnailUrl, addedAt: v.createdAt })),
      total,
      q.page,
      q.limit,
    );
  },
};
