import { Prisma, type FarmerProfile } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AppError, ForbiddenError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import type { AppLang } from '../common-app/common-app.catalog';
import { progressService } from '../content/content.progress';
import { farmDetails, localName } from '../distributor-app/distributor-app.farmers';
import { ENTITY, FarmerAudit, fullName, lockFarmer, newSince, people, villagePaths } from '../farmers/farmers.shared';
import { notAssigned } from '../field-work/visits.shared';
import { assertMobileFree, assertSamePersonLink, assertUserLinkable, endSessions, todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import { recordActivityRemark } from '../schedules/monitoring.service';
import { ACTIVITY_FILE_REF, apiStatus, dayOf, fileKeys, inLang, statusWhere, tally, today } from '../schedules/schedules.shared';
import { descriptor, enabledFields, FIELD_CATALOG, FIELD_KEYS, sameValue } from './officer-farmers.fields';
import type { OfficerFarmerScheduleQuery, OfficerFarmerUpdateInput } from './officer-farmers.validator';

/**
 * Officer App O4.2–O4.6 (Officer App API §8.4): the farmer record for the farmer's own Officer. A farmer is the
 * caller's while its selected Officer is the caller. A live farmer that was the caller's (Officer assignment history
 * or own visits) and moved → 403 NOT_ASSIGNED "This record is no longer assigned to you."; any other → 404.
 * Admin private notes, documents, photo and login details are never returned.
 */
const HISTORY_LIMIT = 100;
const EDIT_CONFLICT = 'This farmer was changed by someone else. Reload and try again.';

// ── "New" badge (O4.1 / O4.2) ───────────────────────────────────────────────
/** When the farmer was linked to officer `me`: the latest OFFICER assignment to me, else the farmer's creation. */
const linkedAtSql = (me: string) =>
  Prisma.sql`COALESCE((SELECT max(a.created_at) FROM sct_farmer_assignments a
     WHERE a.farmer_id = f.id AND a.kind = 'OFFICER' AND a.to_id = ${me}::uuid), f.created_at)`;

/**
 * Ids of my live farmers that are New (optionally only among `onlyIds`): registered within Settings →
 * farmer.newBadgeDays (PRD: "7 days after registration (configurable) or until the record is opened") and not
 * opened by me (O4.2) since the farmer was linked to me.
 */
export async function officerNewFarmerIds(me: string, onlyIds?: string[], now = new Date()): Promise<string[]> {
  const since = await newSince(now);
  if (!since || (onlyIds && !onlyIds.length)) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT f.id::text AS id
      FROM sct_farmer_profiles f
     WHERE f.officer_id = ${me}::uuid AND f.deleted_at IS NULL
       ${onlyIds ? Prisma.sql`AND f.id = ANY(${onlyIds}::uuid[])` : Prisma.empty}
       AND f.created_at >= ${since}
       AND (f.officer_seen_at IS NULL OR f.officer_seen_at < ${linkedAtSql(me)})`;
  return rows.map((r) => r.id);
}

/**
 * Clears New for the farmer's current Officer. Raw SQL on purpose: updated_at is not touched (no false "changed by
 * someone else" for an admin editing at the same time); never earlier than the latest assignment.
 */
async function markSeen(farmerId: string, me: string) {
  await prisma.$executeRaw`
    UPDATE sct_farmer_profiles f
       SET officer_seen_at = GREATEST(clock_timestamp(), ${linkedAtSql(me)})
     WHERE f.id = ${farmerId}::uuid AND f.officer_id = ${me}::uuid`;
}

// ── Access ──────────────────────────────────────────────────────────────────
async function wasMine(me: string, farmerId: string) {
  const [hist, visits] = await Promise.all([
    prisma.farmerAssignment.count({ where: { farmerId, kind: 'OFFICER', OR: [{ toId: me }, { fromId: me }] } }),
    prisma.officerVisit.count({ where: { farmerId, officerId: me } }),
  ]);
  return hist + visits > 0;
}

/** My live farmer, or 403 NOT_ASSIGNED (was mine) / 404. */
async function assertMine(me: string, farmerId: string): Promise<FarmerProfile> {
  const f = await prisma.farmerProfile.findUnique({ where: { id: farmerId } });
  if (f && !f.deletedAt && f.officerId === me) return f;
  if (f && !f.deletedAt && (await wasMine(me, farmerId))) throw notAssigned();
  throw new NotFoundError('Farmer');
}

const villageParts = (paths: Map<string, string>, villageId: string) => {
  const [village = null, taluka = null, district = null] = (paths.get(villageId) ?? '').split(', ').map((x) => x || null);
  return { village, taluka, district };
};

/** Videos completed / articles read over the live farmer education items; null without a Farmer App login. */
async function educationProgress(farmerId: string, userId: string | null) {
  if (!userId) return null;
  const p = await progressService.forProfile('farmer', farmerId);
  if (!p.hasLogin) return null;
  const of = (kind: string) => p.items.filter((i) => i.kind === kind);
  const videos = of('FARMER_VIDEO');
  const articles = of('FARMER_ARTICLE');
  return {
    videos: { completed: videos.filter((i) => i.status === 'COMPLETED').length, total: videos.length },
    articles: { read: articles.filter((i) => i.status === 'COMPLETED').length, total: articles.length },
  };
}

export const officerFarmersService = {
  /** O4.2: farmer details; clears the New badge for me. */
  async get(me: string, farmerId: string, lang: AppLang) {
    const f = await assertMine(me, farmerId);
    const [paths, distributor, plantations, activities, priority, visits, newIds, land, education] = await Promise.all([
      villagePaths([f.villageId]),
      f.distributorId
        ? prisma.distributorProfile.findFirst({
            where: { id: f.distributorId, deletedAt: null },
            select: { id: true, businessName: true, ownerName: true },
          })
        : null,
      prisma.plantation.findMany({
        where: { farmerId, deletedAt: null },
        select: {
          id: true,
          area: true,
          plantationDate: true,
          status: true,
          varietyText: true,
          crop: { select: { name: true, translations: true } },
          variety: { select: { name: true, translations: true } },
          farm: { select: { name: true, areaUnit: { select: { name: true, translations: true } } } },
        },
        orderBy: [{ plantationDate: 'desc' }, { id: 'asc' }],
      }),
      prisma.plantationActivity.findMany({
        where: { farmerId, supersededAt: null, plantation: { deletedAt: null } },
        select: { status: true, dueDate: true, windowEndDate: true, missedBeforeRegistration: true, completedLate: true },
      }),
      prisma.farmerPriorityRecord.findUnique({ where: { farmerId }, select: { priority: true, reason: true, followUpStatus: true } }),
      prisma.officerVisit.findMany({
        where: { farmerId, officerId: me },
        select: { id: true, visitedAt: true, locationFlag: true, purpose: { select: { name: true, translations: true } } },
        orderBy: [{ visitedAt: 'desc' }, { id: 'asc' }],
        take: HISTORY_LIMIT,
      }),
      officerNewFarmerIds(me, [farmerId]),
      farmDetails([f], lang),
      educationProgress(farmerId, f.userId),
    ]);
    const place = villageParts(paths, f.villageId);
    const { counts, compliancePercent } = tally(activities, today());
    const farm = land.get(f.id)!;
    await markSeen(farmerId, me);
    return {
      farmerId: f.id,
      farmerCode: f.code,
      name: fullName(f),
      mobile: f.mobile,
      village: place.village,
      taluka: place.taluka,
      district: place.district,
      selectedDistributor: distributor
        ? { id: distributor.id, firmName: distributor.businessName, ownerName: distributor.ownerName }
        : null,
      registeredAt: f.createdAt,
      isNew: newIds.includes(f.id),
      farmLocation: farm.farmLocation,
      farmName: farm.farmName,
      landArea: farm.landArea,
      landUnit: farm.landUnit,
      crops: plantations.map((p) => ({
        plantationId: p.id,
        crop: localName(p.crop.name, p.crop.translations, lang),
        variety: p.variety ? localName(p.variety.name, p.variety.translations, lang) : p.varietyText,
        area: Number(p.area),
        areaUnit: p.farm.areaUnit ? localName(p.farm.areaUnit.name, p.farm.areaUnit.translations, lang) : null,
        plantingDate: dayOf(p.plantationDate),
        status: p.status,
        farmName: p.farm.name,
      })),
      cropsCultivated: farm.crops,
      scheduleSummary: {
        completed: counts.completed,
        missed: counts.missed,
        upcoming: counts.upcoming + counts.dueToday,
        total: activities.length,
        compliancePercent,
      },
      educationProgress: education,
      priority:
        priority && priority.priority !== 'NORMAL'
          ? { level: priority.priority, reason: priority.reason, followUpStatus: priority.followUpStatus }
          : null,
      visitHistory: visits.map((v) => ({
        visitId: v.id,
        visitedAt: v.visitedAt,
        purpose: localName(v.purpose.name, v.purpose.translations, lang),
        village: place.village,
        locationFlag: v.locationFlag,
      })),
    };
  },

  /** O4.3: the farmer's schedule activities (live plantations, current rows) with submissions and Officer remarks. */
  async schedule(me: string, farmerId: string, q: OfficerFarmerScheduleQuery, lang: AppLang) {
    await assertMine(me, farmerId);
    const todayDay = today();
    const where: Prisma.PlantationActivityWhereInput = {
      farmerId,
      supersededAt: null,
      plantation: { deletedAt: null },
      ...(q.plantationId ? { plantationId: q.plantationId } : {}),
      ...(q.status?.length ? { OR: statusWhere(q.status, todayDay) } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.plantationActivity.findMany({
        where,
        select: {
          id: true,
          plantationId: true,
          dayOffset: true,
          dueDate: true,
          windowEndDate: true,
          status: true,
          completedAt: true,
          completedLate: true,
          missedBeforeRegistration: true,
          scheduleActivity: { select: { title: true } },
          plantation: { select: { crop: { select: { name: true, translations: true } } } },
        },
        orderBy: [{ dueDate: 'asc' }, { dayOffset: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.plantationActivity.count({ where }),
    ]);
    const ids = rows.map((r) => r.id);
    const [photos, remarks] = await Promise.all([
      fileKeys(ACTIVITY_FILE_REF, ids),
      ids.length
        ? prisma.activityRemark.findMany({
            where: { activityId: { in: ids }, authorKind: 'OFFICER' },
            select: { id: true, activityId: true, body: true, authorId: true, createdAt: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          })
        : [],
    ]);
    const authors = await people(remarks.map((r) => r.authorId));
    const items = rows.map((r) => {
      const status = apiStatus(r, todayDay);
      return {
        activityId: r.id,
        plantationId: r.plantationId,
        crop: localName(r.plantation.crop.name, r.plantation.crop.translations, lang),
        title: inLang(r.scheduleActivity.title, lang),
        dayNumber: r.dayOffset,
        dueDate: dayOf(r.dueDate),
        windowEndDate: dayOf(r.windowEndDate),
        status,
        missedBeforeRegistration: r.missedBeforeRegistration,
        submission:
          status === 'COMPLETED' && r.completedAt
            ? { completedAt: r.completedAt, completedLate: r.completedLate, photoCount: photos.get(r.id)?.length ?? 0 }
            : null,
        officerRemarks: remarks
          .filter((x) => x.activityId === r.id)
          .map((x) => ({
            remarkId: x.id,
            remarks: x.body,
            by: (x.authorId && authors.get(x.authorId)?.name) || null,
            at: x.createdAt,
          })),
      };
    });
    return paginated(items, total, q.page, q.limit);
  },

  /** O4.4: an Officer follow-up remark on one of the farmer's current activities (step 14 alert rules). */
  async addRemark(access: AccessContext, me: string, farmerId: string, activityId: string, remarks: string, client: ClientInfo) {
    await assertMine(me, farmerId);
    const row = await prisma.plantationActivity.findUnique({
      where: { id: activityId },
      select: {
        id: true,
        plantationId: true,
        farmerId: true,
        missedBeforeRegistration: true,
        supersededAt: true,
        plantation: { select: { deletedAt: true } },
      },
    });
    if (!row || row.farmerId !== farmerId || row.supersededAt || row.plantation.deletedAt) throw new NotFoundError('Activity');
    const r = await recordActivityRemark(row, { body: remarks }, { userId: access.userId, kind: 'OFFICER' }, client);
    return { remarkId: r.id, at: r.createdAt };
  },

  /** O4.5: the fields the Super Admin enabled (Settings → officer.farmerEditableFields), with current values. */
  async editableFields(me: string, farmerId: string) {
    const f = await assertMine(me, farmerId);
    return { fields: (await enabledFields()).map((k) => descriptor(k, f)) };
  },

  /**
   * O4.6: updates enabled fields only (another key → 403 FORBIDDEN), each value checked like the Admin farmer edit
   * (422 body.fields.<key>); at least one value must change (422). One farmer activity history entry (audit
   * FARMER_UPDATED, old / new values, the Officer's user, Update Remarks, channel OFFICER_APP). A new mobile signs the
   * farmer out everywhere. No notification (Officer App API O4.6).
   */
  async update(access: AccessContext, me: string, farmerId: string, input: OfficerFarmerUpdateInput, client: ClientInfo) {
    const f = await assertMine(me, farmerId);
    const enabled = new Set(await enabledFields());
    const sent = Object.keys(input.fields);
    const blocked = sent.filter((k) => !enabled.has(k));
    if (blocked.length) throw new ForbiddenError(`You cannot edit these farmer fields: ${blocked.join(', ')}.`);

    // Values (field rules), then business rules.
    const issues: ErrorDetail[] = [];
    const values: Record<string, unknown> = {};
    for (const key of sent) {
      const r = FIELD_CATALOG[key]!.schema.safeParse(input.fields[key]);
      if (r.success) values[key] = r.data;
      else issues.push({ field: `body.fields.${key}`, message: r.error.issues[0]?.message ?? 'Invalid value' });
    }
    if (issues.length) throw new ValidationError(issues);

    // Catalog order, so updatedFields / history read the same whatever order the app sent.
    const changed = FIELD_KEYS.filter((k) => k in values && !sameValue(FIELD_CATALOG[k]!.read(f), values[k] as never));
    if (!changed.length) throw new ValidationError([{ field: 'body.fields', message: 'At least one field must change.' }]);
    await checkRules(f, values, changed);

    const data: Prisma.FarmerProfileUncheckedUpdateInput = {};
    const oldValues: Record<string, unknown> = {};
    const newValues: Record<string, unknown> = {};
    for (const k of changed) {
      Object.assign(data, FIELD_CATALOG[k]!.write(values[k] as never));
      oldValues[k] = FIELD_CATALOG[k]!.read(f);
      newValues[k] = values[k];
    }
    const mobileChanged = changed.includes('mobile');
    const historyId = await prisma.$transaction(async (tx) => {
      const locked = await lockFarmer(tx, farmerId, f.updatedAt, undefined, EDIT_CONFLICT);
      if (locked.officerId !== me) throw notAssigned();
      await tx.farmerProfile.update({ where: { id: farmerId }, data: { ...data, updatedById: access.userId } });
      const sessionsEnded = mobileChanged ? await endSessions(f.userId, tx, 'MOBILE_CHANGED') : 0;
      // The old number's farmer-app login row goes too (it would still open this farmer's account).
      if (mobileChanged && f.userId)
        await tx.appAccount.deleteMany({ where: { app: 'FARMER', userId: f.userId, NOT: { mobile: data.mobile as string } } });
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.UPDATED,
          entityType: ENTITY,
          entityId: farmerId,
          oldValues,
          newValues: {
            ...newValues,
            updateRemarks: input.updateRemarks,
            channel: 'OFFICER_APP',
            ...(sessionsEnded ? { sessionsEnded } : {}),
          },
          client,
        },
        tx,
      );
      const row = await tx.auditLog.findFirstOrThrow({
        where: { entityType: ENTITY, entityId: farmerId, action: FarmerAudit.UPDATED, actorId: access.userId },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      return row.id;
    });
    return { farmerId, historyId, updatedFields: changed };
  },
};

/** Admin-edit rules for the changed values: minimum age, land unit / crops masters, mobile free (422 per field). */
async function checkRules(f: FarmerProfile, values: Record<string, unknown>, changed: string[]) {
  const issues: ErrorDetail[] = [];
  const add = (key: string, message: string) => issues.push({ field: `body.fields.${key}`, message });
  const has = (k: string) => changed.includes(k);

  if (has('dateOfBirth') && values.dateOfBirth) {
    const min = await getSetting<number>('farmer.minAge');
    const t = todayIst();
    if ((values.dateOfBirth as string) > `${Number(t.slice(0, 4)) - min}${t.slice(4)}`)
      add('dateOfBirth', `The farmer must be at least ${min} years old`);
  }
  const area = has('landArea') ? (values.landArea as number | null) : f.landArea;
  const unit = has('landUnitId') ? (values.landUnitId as string | null) : f.landUnitId;
  if (has('landUnitId') && unit) {
    const u = await prisma.masterValue.findUnique({ where: { id: unit }, select: { type: true, isActive: true } });
    if (!u || u.type !== 'land_unit' || !u.isActive) add('landUnitId', 'Select a land area unit.');
  }
  if ((has('landArea') || has('landUnitId')) && area !== null && !unit)
    add(has('landUnitId') ? 'landUnitId' : 'landArea', 'Select a land area unit.');
  if (has('cropIds')) {
    const ids = values.cropIds as string[];
    const live = ids.length ? await prisma.crop.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true } }) : [];
    if (ids.some((id) => !live.some((c) => c.id === id))) add('cropIds', 'This crop is not available. Choose crops from the list.');
  }
  if (has('mobile')) {
    const mobile = values.mobile as string;
    try {
      await assertMobileFree('farmer', mobile, f.id);
      if (f.userId) {
        await assertUserLinkable('farmer', f.userId, mobile, f.id);
        await assertSamePersonLink('farmer', mobile, f.userId);
      }
    } catch (e) {
      // Never name another person's record to the Officer.
      if (!(e instanceof AppError) || e.statusCode >= 500) throw e;
      add('mobile', 'This mobile number is already registered with SCT Vedic.');
    }
  }
  if (issues.length) throw new ValidationError(issues);
}
