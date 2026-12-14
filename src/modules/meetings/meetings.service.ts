import { Prisma, type Meeting, type MeetingApp, type MeetingType } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AppError, ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { csvRow } from '../../utils/csv';
import { logger } from '../../utils/logger';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { findLive, istDayStart, nextDay, villagePaths } from '../farmers/farmers.shared';
import { resolveAudienceProfiles } from '../notifications/notifications.audience';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import type { Audience } from '../notifications/notifications.validator';
import {
  appSettings,
  audienceLabel,
  candidatesOf,
  canChangeOf,
  derivedStatus,
  FARMER_DURATIONS,
  fmtDate,
  fmtDmyHm,
  fmtDuration,
  fmtTime,
  groupedNumber,
  istDateOf,
  istInstant,
  LIMITS,
  lockMeeting,
  lockMeetings,
  MEETING_ENTITY,
  MeetingAudit,
  meetingConfig,
  meetingDetail,
  meetingLink,
  MeetingMsg,
  meetingTargetUserIds,
  meetingVars,
  planReminders,
  templateOf,
  toMeetings,
  zoomPlan,
} from './meetings.shared';
import type {
  CancelMeetingInput,
  CandidatesQuery,
  CreateMeetingInput,
  FarmerMeetingsQuery,
  MeetingsQuery,
  ParticipationExportQuery,
  ParticipationQuery,
  UpdateMeetingInput,
} from './meetings.validator';
import { driverFor, zoomConfig, ZoomError, type ZoomMeetingRef } from './zoom';

/**
 * Meetings (Admin Panel §10.1, DA27–DA28; build step 16): Group and One-to-One Zoom meetings for farmers and
 * distributors — audience snapshot, capacity and overlap checks, reminders, notifications, Copy Meeting Link,
 * participation (join attempts) and its CSV, and the farmer record's Meetings tab. OWN scope = meetings you
 * created. Every create / edit / cancel takes the meetings advisory lock, then the meeting row, then calls Zoom,
 * then writes; a Zoom failure rolls everything back.
 */
const VIEW = 'meetings:view';
const TX = { timeout: 60_000, maxWait: 10_000 };
export const MAX_EXPORT_ROWS = 10_000;

const who = (app: MeetingApp) => (app === 'FARMER' ? 'farmer' : 'distributor');
const orList = (xs: number[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}` : String(xs[0] ?? ''));
const like = (s: string) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;
const stale = (cur: { updatedAt: Date }, expected?: string) => !!expected && cur.updatedAt.getTime() !== new Date(expected).getTime();

/** The audience as stored: lists de-duplicated and always present. */
function normalise(a: Audience): Audience {
  const u = (xs: string[] | undefined) => [...new Set(xs ?? [])];
  if (a.mode === 'FILTERED') return { mode: 'FILTERED', locationIds: u(a.locationIds), tierIds: u(a.tierIds), cropIds: u(a.cropIds) };
  if (a.mode === 'SELECTED') return { mode: 'SELECTED', profileIds: u(a.profileIds) };
  return { mode: 'ALL' };
}

/** App rules of an audience (422 field errors). Preview checks GROUP rules. */
function audienceIssues(app: MeetingApp, type: MeetingType, a: Audience): ErrorDetail[] {
  const out: ErrorDetail[] = [];
  if (a.mode === 'FILTERED') {
    if (app === 'FARMER' && a.tierIds.length) out.push({ field: 'body.audience.tierIds', message: 'Roles apply to distributors only.' });
    if (app === 'DISTRIBUTOR' && a.cropIds.length) out.push({ field: 'body.audience.cropIds', message: 'Crops apply to farmers only.' });
    if (!a.locationIds.length && !a.tierIds.length && !a.cropIds.length)
      out.push({ field: 'body.audience', message: 'Choose at least one filter.' });
  }
  if (type === 'ONE_TO_ONE' && (a.mode !== 'SELECTED' || a.profileIds.length !== 1))
    out.push({ field: 'body.audience', message: `Choose exactly one ${who(app)}.` });
  return out;
}

/** A One-to-One participant must be live, ACTIVE and have an app login (linked active user, login on). */
async function eligible(app: MeetingApp, profileId: string) {
  const p =
    app === 'FARMER'
      ? await prisma.farmerProfile.findFirst({
          where: { id: profileId, deletedAt: null, status: 'ACTIVE', loginEnabled: true },
          select: { userId: true },
        })
      : await prisma.distributorProfile.findFirst({
          where: { id: profileId, deletedAt: null, accountStatus: 'ACTIVE', loginEnabled: true },
          select: { userId: true },
        });
  if (!p?.userId) return false;
  return !!(await prisma.user.findFirst({ where: { id: p.userId, isActive: true, deletedAt: null }, select: { id: true } }));
}

type MeetingFields = Pick<
  UpdateMeetingInput,
  'title' | 'agenda' | 'date' | 'startTime' | 'durationMinutes' | 'hostName' | 'audience' | 'confirmOverCapacity'
>;

/**
 * Validates a create / edit body for the app and type and resolves the audience: 422 field errors, 422 when a
 * group matches nobody, 409 OVER_CAPACITY unless confirmed.
 */
async function prepare(app: MeetingApp, type: MeetingType, input: MeetingFields, now: Date) {
  const [plan, settings] = await Promise.all([zoomPlan(), appSettings(app)]);
  const issues: ErrorDetail[] = [];
  if (app === 'FARMER') {
    if (input.agenda && input.agenda.length > LIMITS.FARMER.agendaMax)
      issues.push({ field: 'body.agenda', message: `Agenda: at most ${LIMITS.FARMER.agendaMax} characters` });
    const durations = FARMER_DURATIONS.filter((d) => d <= plan.maxDurationMinutes);
    if (!durations.includes(input.durationMinutes))
      issues.push({ field: 'body.durationMinutes', message: `Choose ${orList(durations)} minutes.` });
    if (input.hostName && input.hostName.length > LIMITS.FARMER.hostMax)
      issues.push({ field: 'body.hostName', message: `Host name: at most ${LIMITS.FARMER.hostMax} characters` });
  } else {
    const min = LIMITS.DISTRIBUTOR.minDurationMinutes;
    if (input.durationMinutes < min || input.durationMinutes > plan.maxDurationMinutes)
      issues.push({ field: 'body.durationMinutes', message: `Duration must be ${min} to ${plan.maxDurationMinutes} minutes.` });
    if (!input.hostName || input.hostName.length < LIMITS.DISTRIBUTOR.hostMin)
      issues.push({ field: 'body.hostName', message: 'Enter the host / speaker name (2–100 characters).' });
  }
  const startAt = istInstant(input.date, input.startTime);
  if (input.date < istDateOf(now)) issues.push({ field: 'body.date', message: 'Choose today or a later date.' });
  else if (startAt <= now) issues.push({ field: 'body.startTime', message: 'Start time must be later than now.' });
  const audience = normalise(input.audience);
  issues.push(...audienceIssues(app, type, audience));
  if (issues.length) throw new ValidationError(issues);

  if (type === 'ONE_TO_ONE' && audience.mode === 'SELECTED' && !(await eligible(app, audience.profileIds[0]!)))
    throw new ValidationError([{ field: 'body.audience.profileIds', message: `This ${who(app)} is not active or has no app login.` }]);
  const resolved = await resolveAudienceProfiles(app, audience);
  if (!resolved.matched) throw new ValidationError([{ field: 'body.audience', message: `No ${who(app)}s match this audience.` }]);
  checkCapacity(app, resolved.matched, plan.maxParticipants, input.confirmOverCapacity);
  return {
    startAt,
    endAt: new Date(startAt.getTime() + input.durationMinutes * 60_000),
    audience,
    profileIds: resolved.profileIds,
    label: await audienceLabel(app, audience),
    plan,
    settings,
  };
}

function checkCapacity(app: MeetingApp, matched: number, max: number, confirmed: boolean) {
  if (matched + 1 <= max || confirmed) return;
  throw new AppError(
    409,
    'OVER_CAPACITY',
    `This audience has ${matched} ${who(app)}s – more than the Zoom limit of ${max} participants including the host. Reduce the audience or confirm to schedule anyway.`,
    [
      { field: 'audienceCount', message: String(matched) },
      { field: 'maxParticipants', message: String(max) },
    ],
  );
}

/** Zoom failures become 503 THIRD_PARTY_ERROR with the step's message (AppErrors, e.g. "not configured", pass). */
function zoomFailure(err: unknown, message: string): never {
  if (err instanceof AppError) throw err;
  logger.warn({ err: err instanceof ZoomError ? { message: err.message, status: err.status } : err }, 'Zoom call failed');
  throw new AppError(503, 'THIRD_PARTY_ERROR', message);
}

async function assertNoOverlap(tx: Prisma.TransactionClient, startAt: Date, endAt: Date, allowOverlap: boolean, exceptId?: string) {
  if (allowOverlap) return;
  const other = await tx.meeting.findFirst({
    where: { status: 'SCHEDULED', startAt: { lt: endAt }, endAt: { gt: startAt }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (other) throw new AppError(409, 'MEETING_OVERLAP', MeetingMsg.OVERLAP);
}

/** Edit / cancel only before the start: cancelled, started or stale → 409. */
function assertChangeable(m: Meeting, now: Date, expectedUpdatedAt?: string) {
  if (m.status === 'CANCELLED') throw new ConflictError(MeetingMsg.CANCELLED);
  if (!canChangeOf(m, now)) throw new ConflictError(MeetingMsg.STARTED);
  if (stale(m, expectedUpdatedAt)) throw new ConflictError(MeetingMsg.STALE);
}

/** The meeting for an admin view or action: 404 when missing; OWN scope (created by the caller) on every key. */
async function findMeeting(access: AccessContext, id: string, keys: string | string[]) {
  const m = await prisma.meeting.findUnique({ where: { id } });
  if (!m) throw new NotFoundError('Meeting');
  for (const key of ([] as string[]).concat(keys)) assertOwnership(access, key, m.createdById);
  return m;
}

const targetRow = (app: MeetingApp, meetingId: string, profileId: string) =>
  app === 'FARMER' ? { meetingId, farmerId: profileId } : { meetingId, distributorId: profileId };

async function addTargets(tx: Prisma.TransactionClient, app: MeetingApp, meetingId: string, ids: string[]) {
  for (let i = 0; i < ids.length; i += 1000)
    await tx.meetingTarget.createMany({ data: ids.slice(i, i + 1000).map((p) => targetRow(app, meetingId, p)), skipDuplicates: true });
}

const auditValues = (m: Pick<Meeting, 'title' | 'startAt' | 'durationMinutes' | 'hostName' | 'audienceLabel' | 'targetCount'>) => ({
  title: m.title,
  startAt: m.startAt.toISOString(),
  durationMinutes: m.durationMinutes,
  hostName: m.hostName,
  audienceLabel: m.audienceLabel,
  targetCount: m.targetCount,
});

/** SCHEDULED: not started; LIVE: started, not ended; COMPLETED: ended; CANCELLED: stored. */
function statusWhere(s: string, now: Date): Prisma.MeetingWhereInput {
  if (s === 'CANCELLED') return { status: 'CANCELLED' };
  if (s === 'SCHEDULED') return { status: 'SCHEDULED', startAt: { gt: now } };
  if (s === 'LIVE') return { status: 'SCHEDULED', startAt: { lte: now }, endAt: { gt: now } };
  return { status: 'SCHEDULED', endAt: { lte: now } };
}

// ── Participation ───────────────────────────────────────────────────────────
type Filters = { status?: 'JOINED' | 'NOT_JOINED'; search?: string };

function participationSql(m: Meeting, q: Filters) {
  const farmer = m.app === 'FARMER';
  const table = Prisma.raw(farmer ? 'sct_farmer_profiles' : 'sct_distributor_profiles');
  const col = Prisma.raw(farmer ? 'farmer_id' : 'distributor_id');
  const name = Prisma.raw(farmer ? "concat_ws(' ', p.first_name, p.last_name)" : "p.owner_name || ' – ' || p.business_name");
  const s = q.search ? like(q.search) : null;
  const search = s ? Prisma.sql`AND (${name} ILIKE ${s} OR p.mobile LIKE ${s} OR p.code ILIKE ${s})` : Prisma.empty;
  const having =
    q.status === 'JOINED'
      ? Prisma.sql`HAVING count(a.id) > 0`
      : q.status === 'NOT_JOINED'
        ? Prisma.sql`HAVING count(a.id) = 0`
        : Prisma.empty;
  return Prisma.sql`
    SELECT p.id::text AS id, count(a.id)::int AS attempts, min(a.joined_at) AS first_at, max(a.joined_at) AS last_at, ${name} AS name, p.code AS code
    FROM sct_meeting_targets t
    JOIN ${table} p ON p.id = t.${col}
    LEFT JOIN sct_meeting_join_attempts a ON a.meeting_id = t.meeting_id AND a.${col} = t.${col}
    WHERE t.meeting_id = ${m.id}::uuid ${search}
    GROUP BY p.id ${having}`;
}
type PartRow = { id: string; attempts: number; first_at: Date | null; last_at: Date | null; name: string; code: string };
const participationOrder = Prisma.sql`ORDER BY (attempts > 0) DESC, last_at DESC NULLS LAST, name ASC, code ASC`;

async function participationRows(m: Meeting, q: Filters, page: { skip: number; take: number }) {
  const base = participationSql(m, q);
  const rows = await prisma.$queryRaw<PartRow[]>`SELECT * FROM (${base}) x ${participationOrder} LIMIT ${page.take} OFFSET ${page.skip}`;
  const profiles = await candidatesOf(
    m.app,
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({
    profile: profiles.get(r.id)!,
    status: r.attempts > 0 ? ('JOINED' as const) : ('NOT_JOINED' as const),
    firstJoinedAt: r.first_at,
    lastJoinedAt: r.last_at,
    attempts: r.attempts,
  }));
}

export const meetingsService = {
  config: meetingConfig,

  /** FARMER: active crops by name. DISTRIBUTOR: active roles (tiers) by sort order. */
  async audienceOptions(app: MeetingApp) {
    if (app === 'FARMER') {
      const crops = await prisma.crop.findMany({
        where: { isActive: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true },
      });
      return { crops, tiers: [] };
    }
    const tiers = await prisma.tier.findMany({
      where: { isActive: true, deletedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true },
    });
    return { crops: [], tiers };
  },

  /** Active farmers / distributors with an app login (linked active user, login on), by name. Not ownership-scoped. */
  async candidates(q: CandidatesQuery) {
    const farmer = q.app === 'FARMER';
    const s = q.search ? like(q.search) : null;
    const where = farmer
      ? Prisma.sql`p.deleted_at IS NULL AND p.status = 'ACTIVE' AND p.login_enabled
          ${s ? Prisma.sql`AND (concat_ws(' ', p.first_name, p.last_name) ILIKE ${s} OR p.mobile LIKE ${s} OR p.code ILIKE ${s})` : Prisma.empty}`
      : Prisma.sql`p.deleted_at IS NULL AND p.account_status = 'ACTIVE' AND p.login_enabled
          ${s ? Prisma.sql`AND (p.owner_name ILIKE ${s} OR p.business_name ILIKE ${s} OR p.mobile LIKE ${s} OR p.code ILIKE ${s})` : Prisma.empty}`;
    const from = Prisma.sql`FROM ${Prisma.raw(farmer ? 'sct_farmer_profiles' : 'sct_distributor_profiles')} p
      JOIN users u ON u.id = p.user_id AND u.is_active AND u.deleted_at IS NULL
      WHERE ${where}`;
    const order = Prisma.raw(farmer ? 'p.first_name, p.last_name NULLS FIRST, p.code' : 'p.owner_name, p.business_name, p.code');
    const [rows, [count]] = await Promise.all([
      prisma.$queryRaw<
        { id: string }[]
      >`SELECT p.id::text AS id ${from} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n ${from}`,
    ]);
    const map = await candidatesOf(
      q.app,
      rows.map((r) => r.id),
    );
    return paginated(
      rows.map((r) => map.get(r.id)!),
      count?.n ?? 0,
      q.page,
      q.limit,
    );
  },

  /** Audience size and capacity, with the create rules for a group (no "matches nobody" error). */
  async preview(app: MeetingApp, input: Audience) {
    const audience = normalise(input);
    const issues = audienceIssues(app, 'GROUP', audience);
    if (issues.length) throw new ValidationError(issues);
    const [{ matched, reachable, withoutLogin }, plan] = await Promise.all([resolveAudienceProfiles(app, audience), zoomPlan()]);
    return { matched, reachable, withoutLogin, maxParticipants: plan.maxParticipants, overCapacity: matched + 1 > plan.maxParticipants };
  },

  async list(access: AccessContext, q: MeetingsQuery) {
    const now = new Date();
    const own = ownershipFilter(access, 'meetings:list');
    const and: Prisma.MeetingWhereInput[] = [{ app: q.app, ...own }];
    if (q.type) and.push({ type: q.type });
    if (q.period === 'UPCOMING') and.push({ status: 'SCHEDULED', endAt: { gt: now } });
    if (q.period === 'PAST') and.push({ OR: [{ status: 'CANCELLED' }, { endAt: { lte: now } }] });
    if (q.status) and.push({ OR: q.status.map((s) => statusWhere(s, now)) });
    if (q.from) and.push({ startAt: { gte: istDayStart(q.from) } });
    if (q.to) and.push({ startAt: { lt: istDayStart(nextDay(q.to)) } });
    if (q.search) {
      const c = { contains: q.search, mode: 'insensitive' as const };
      and.push({
        OR: [
          { title: c },
          { hostName: c },
          {
            type: 'ONE_TO_ONE',
            targets: {
              some: {
                OR: [
                  { farmer: { OR: [{ firstName: c }, { lastName: c }, { code: c }] } },
                  { distributor: { OR: [{ ownerName: c }, { businessName: c }, { code: c }] } },
                ],
              },
            },
          },
        ],
      });
    }
    const where: Prisma.MeetingWhereInput = { AND: and };
    const dir = q.period === 'UPCOMING' ? 'asc' : 'desc';
    const [rows, total] = await Promise.all([
      prisma.meeting.findMany({
        where,
        orderBy: [{ startAt: dir }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.meeting.count({ where }),
    ]);
    return paginated(await toMeetings(rows, now), total, q.page, q.limit);
  },

  async get(access: AccessContext, id: string) {
    await findMeeting(access, id, VIEW);
    return meetingDetail(id);
  },

  /**
   * Schedules a meeting: validation, audience snapshot, capacity, overlap, Zoom, reminders, notifications to the
   * audience (MEETING_SCHEDULED_<APP>), audit. A Zoom failure saves nothing (503); when the save fails after
   * Zoom created the meeting, the Zoom meeting is deleted again (best effort).
   */
  async create(access: AccessContext, input: CreateMeetingInput, client: ClientInfo) {
    const now = new Date();
    const p = await prepare(input.app, input.type, input, now);
    const driver = driverFor(zoomConfig().mode);
    const zoom: { ref?: ZoomMeetingRef } = {};
    let id: string;
    try {
      id = await afterCommitPushes(() =>
        prisma.$transaction(async (tx) => {
          await lockMeetings(tx);
          await assertNoOverlap(tx, p.startAt, p.endAt, p.plan.allowOverlap);
          try {
            zoom.ref = await driver.createMeeting({
              topic: input.title,
              agenda: input.agenda,
              startAt: p.startAt,
              durationMinutes: input.durationMinutes,
            });
          } catch (err) {
            zoomFailure(err, MeetingMsg.ZOOM_CREATE);
          }
          const m = await tx.meeting.create({
            data: {
              app: input.app,
              type: input.type,
              title: input.title,
              agenda: input.agenda,
              startAt: p.startAt,
              durationMinutes: input.durationMinutes,
              endAt: p.endAt,
              hostName: input.hostName,
              audience: p.audience as Prisma.InputJsonValue,
              audienceLabel: p.label,
              targetCount: p.profileIds.length,
              zoomMode: driver.mode,
              zoomMeetingId: zoom.ref!.meetingNumber,
              passcode: zoom.ref!.passcode,
              joinUrl: zoom.ref!.joinUrl,
              createdById: access.userId,
              updatedById: access.userId,
            },
          });
          await addTargets(tx, input.app, m.id, p.profileIds);
          await planReminders(tx, m, p.settings, now);
          await notify(
            {
              template: templateOf('SCHEDULED', m.app),
              userIds: await meetingTargetUserIds(m.id, tx),
              vars: meetingVars(m),
              deepLink: meetingLink(m.id),
            },
            tx,
          );
          await auditService.log(
            {
              actorId: access.userId,
              action: MeetingAudit.CREATED,
              entityType: MEETING_ENTITY,
              entityId: m.id,
              newValues: { app: m.app, type: m.type, ...auditValues(m), zoomMode: m.zoomMode },
              client,
            },
            tx,
          );
          return m.id;
        }, TX),
      );
    } catch (err) {
      if (zoom.ref) {
        await driver
          .deleteMeeting(zoom.ref.meetingNumber)
          .catch((e: unknown) => logger.warn({ err: (e as Error)?.message }, 'Could not delete the Zoom meeting of a failed save'));
      }
      throw err;
    }
    return meetingDetail(id);
  },

  /**
   * Edit / reschedule before the start (app and type stay). Zoom is updated when the title, agenda, start or
   * duration changed; the audience is resolved again (new targets added, removed ones dropped, join attempts
   * kept); reminders are planned again when the start moved. Kept targets get MEETING_RESCHEDULED_<APP> when the
   * title, date, time, duration or host changed; new targets MEETING_SCHEDULED_<APP>; removed ones nothing.
   */
  async update(access: AccessContext, id: string, input: UpdateMeetingInput, client: ClientInfo) {
    const now = new Date();
    const cur = await findMeeting(access, id, ['meetings:edit', VIEW]);
    assertChangeable(cur, now, input.expectedUpdatedAt);
    const p = await prepare(cur.app, cur.type, input, now);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        await lockMeetings(tx);
        const m = await lockMeeting(tx, id);
        assertChangeable(m, new Date(), input.expectedUpdatedAt);
        await assertNoOverlap(tx, p.startAt, p.endAt, p.plan.allowOverlap, id);
        const startMoved = m.startAt.getTime() !== p.startAt.getTime();
        const zoomChanged =
          startMoved || m.title !== input.title || m.agenda !== input.agenda || m.durationMinutes !== input.durationMinutes;
        if (zoomChanged) {
          try {
            await driverFor(m.zoomMode).updateMeeting(m.zoomMeetingId, {
              topic: input.title,
              agenda: input.agenda,
              startAt: p.startAt,
              durationMinutes: input.durationMinutes,
            });
          } catch (err) {
            zoomFailure(err, MeetingMsg.ZOOM_UPDATE);
          }
        }
        const updated = await tx.meeting.update({
          where: { id },
          data: {
            title: input.title,
            agenda: input.agenda,
            startAt: p.startAt,
            endAt: p.endAt,
            durationMinutes: input.durationMinutes,
            hostName: input.hostName,
            audience: p.audience as Prisma.InputJsonValue,
            audienceLabel: p.label,
            targetCount: p.profileIds.length,
            updatedById: access.userId,
          },
        });
        // Snapshot diff by profile id (join attempts are kept).
        const existing = await tx.meetingTarget.findMany({
          where: { meetingId: id },
          select: { id: true, farmerId: true, distributorId: true },
        });
        const pid = (t: { farmerId: string | null; distributorId: string | null }) => (m.app === 'FARMER' ? t.farmerId : t.distributorId)!;
        const before = new Set(existing.map(pid));
        const next = new Set(p.profileIds);
        const removed = existing.filter((t) => !next.has(pid(t))).map((t) => t.id);
        const added = p.profileIds.filter((x) => !before.has(x));
        const kept = p.profileIds.filter((x) => before.has(x));
        for (let i = 0; i < removed.length; i += 1000)
          await tx.meetingTarget.deleteMany({ where: { id: { in: removed.slice(i, i + 1000) } } });
        await addTargets(tx, m.app, id, added);
        if (startMoved) await planReminders(tx, updated, p.settings, now);

        const visible =
          startMoved ||
          m.title !== updated.title ||
          m.durationMinutes !== updated.durationMinutes ||
          (m.hostName ?? '') !== (updated.hostName ?? '');
        const vars = meetingVars(updated);
        const deepLink = meetingLink(id);
        if (visible && kept.length)
          await notify(
            { template: templateOf('RESCHEDULED', m.app), userIds: await meetingTargetUserIds(id, tx, kept), vars, deepLink },
            tx,
          );
        if (added.length)
          await notify(
            { template: templateOf('SCHEDULED', m.app), userIds: await meetingTargetUserIds(id, tx, added), vars, deepLink },
            tx,
          );
        await auditService.log(
          {
            actorId: access.userId,
            action: MeetingAudit.UPDATED,
            entityType: MEETING_ENTITY,
            entityId: id,
            oldValues: auditValues(m),
            newValues: { ...auditValues(updated), added: added.length, removed: removed.length },
            client,
          },
          tx,
        );
      }, TX),
    );
    return meetingDetail(id);
  },

  /**
   * Cancel before the start: reason (DISTRIBUTOR 3–500 required, FARMER optional), Zoom meeting deleted, pending
   * reminders skipped, the audience told (MEETING_CANCELLED_<APP>).
   */
  async cancel(access: AccessContext, id: string, input: CancelMeetingInput, client: ClientInfo) {
    const cur = await findMeeting(access, id, ['meetings:edit', VIEW]);
    assertChangeable(cur, new Date(), input.expectedUpdatedAt);
    const reason = input.reason ?? null;
    if (cur.app === 'DISTRIBUTOR' && (!reason || reason.length < 3))
      throw new ValidationError([{ field: 'body.reason', message: 'Enter the reason for cancelling (3–500 characters).' }]);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        await lockMeetings(tx);
        const m = await lockMeeting(tx, id);
        const now = new Date();
        assertChangeable(m, now, input.expectedUpdatedAt);
        try {
          await driverFor(m.zoomMode).deleteMeeting(m.zoomMeetingId);
        } catch (err) {
          zoomFailure(err, MeetingMsg.ZOOM_CANCEL);
        }
        await tx.meeting.update({
          where: { id },
          data: { status: 'CANCELLED', cancelReason: reason, cancelledAt: now, cancelledById: access.userId, updatedById: access.userId },
        });
        await tx.meetingReminder.updateMany({ where: { meetingId: id, status: 'PENDING' }, data: { status: 'SKIPPED' } });
        await notify(
          {
            template: templateOf('CANCELLED', m.app),
            userIds: await meetingTargetUserIds(id, tx),
            vars: meetingVars(m, { reason: reason ?? '' }),
            deepLink: meetingLink(id),
          },
          tx,
        );
        await auditService.log(
          {
            actorId: access.userId,
            action: MeetingAudit.CANCELLED,
            entityType: MEETING_ENTITY,
            entityId: id,
            oldValues: { status: m.status },
            newValues: { status: 'CANCELLED', reason, title: m.title, startAt: m.startAt.toISOString() },
            client,
          },
          tx,
        );
      }, TX),
    );
    return meetingDetail(id);
  },

  /** Copy Meeting Link (ONE_TO_ONE, not cancelled, not ended): join link, meeting ID, passcode and a text to paste. */
  async link(access: AccessContext, id: string, client: ClientInfo) {
    const m = await findMeeting(access, id, VIEW);
    if (m.type !== 'ONE_TO_ONE') throw new ConflictError(MeetingMsg.ONE_TO_ONE_LINK);
    if (m.status === 'CANCELLED') throw new ConflictError(MeetingMsg.CANCELLED);
    if (derivedStatus(m) === 'COMPLETED') throw new ConflictError(MeetingMsg.ENDED);
    const shareText = [
      `SCT Vedic meeting: ${m.title}`,
      `${fmtDate(m.startAt)}, ${fmtTime(m.startAt)} IST (${fmtDuration(m.durationMinutes)})`,
      `Join: ${m.joinUrl}`,
      `Meeting ID: ${groupedNumber(m.zoomMeetingId)}`,
      `Passcode: ${m.passcode}`,
    ].join('\n');
    await auditService.log({
      actorId: access.userId,
      action: MeetingAudit.LINK_COPIED,
      entityType: MEETING_ENTITY,
      entityId: id,
      newValues: { title: m.title },
      client,
    });
    return { joinUrl: m.joinUrl, zoomMeetingId: m.zoomMeetingId, passcode: m.passcode, shareText };
  },

  /** DA28: current targets (deleted profiles included) with their join attempts; joined first (latest desc), then by name. */
  async participation(access: AccessContext, id: string, q: ParticipationQuery) {
    const m = await findMeeting(access, id, VIEW);
    const [items, [count]] = await Promise.all([
      participationRows(m, q, { skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM (${participationSql(m, q)}) x`,
    ]);
    return paginated(items, count?.n ?? 0, q.page, q.limit);
  },

  /** CSV (UTF-8 BOM, ≤ 10 000 rows) of the participation with the same filters. */
  async exportParticipation(access: AccessContext, id: string, q: ParticipationExportQuery, res: Response, client: ClientInfo) {
    const m = await findMeeting(access, id, ['meetings:export', VIEW]);
    const rows = await participationRows(m, q, { skip: 0, take: MAX_EXPORT_ROWS });
    const ids = rows.map((r) => r.profile.id);
    const farmer = m.app === 'FARMER';
    // Farmers: village and the rest of its path; distributors: role and every area.
    const place = new Map<string, { first: string; area: string }>();
    if (farmer) {
      const fs = await prisma.farmerProfile.findMany({ where: { id: { in: ids } }, select: { id: true, villageId: true } });
      const paths = await villagePaths(fs.map((f) => f.villageId));
      for (const f of fs) {
        const [village = '', ...rest] = (paths.get(f.villageId) ?? '').split(', ');
        place.set(f.id, { first: village, area: rest.join(', ') });
      }
    } else {
      const ds = await prisma.distributorProfile.findMany({
        where: { id: { in: ids } },
        select: { id: true, areas: { select: { location: { select: { name: true } } } } },
      });
      for (const d of ds)
        place.set(d.id, {
          first: '',
          area: d.areas
            .map((a) => a.location.name)
            .sort((a, b) => a.localeCompare(b))
            .join(', '),
        });
    }
    let out =
      '﻿' + csvRow(['Code', 'Name', 'Mobile', farmer ? 'Village' : 'Role', 'Area', 'Status', 'First join', 'Latest join', 'Join attempts']);
    for (const r of rows) {
      const pl = place.get(r.profile.id);
      out += csvRow([
        r.profile.code,
        r.profile.name,
        r.profile.mobile,
        farmer ? (pl?.first ?? '') : (r.profile.tier ?? ''),
        pl?.area ?? '',
        r.status === 'JOINED' ? 'Joined' : 'Not joined',
        fmtDmyHm(r.firstJoinedAt),
        fmtDmyHm(r.lastJoinedAt),
        r.attempts,
      ]);
    }
    const { format: _format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: MeetingAudit.PARTICIPATION_EXPORTED,
      entityType: MEETING_ENTITY,
      entityId: id,
      newValues: { count: rows.length, filters, title: m.title },
      client,
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="meeting-participation-${istDateOf(m.startAt).replace(/-/g, '')}-${m.id.slice(0, 8)}.csv"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.send(out);
  },

  /**
   * Farmer record → Meetings tab (farmers:view + farmer ownership, and meetings:list + OWN = meetings you
   * created): meetings that targeted the farmer, newest first, with the farmer's own join attempts.
   */
  async farmerMeetings(access: AccessContext, farmerId: string, q: FarmerMeetingsQuery) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:view', f.createdById);
    const own = ownershipFilter(access, 'meetings:list');
    const where: Prisma.MeetingWhereInput = { targets: { some: { farmerId } }, ...own, ...(q.type ? { type: q.type } : {}) };
    const now = new Date();
    const [rows, total] = await Promise.all([
      prisma.meeting.findMany({
        where,
        orderBy: [{ startAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.meeting.count({ where }),
    ]);
    const joins = await prisma.meetingJoinAttempt.groupBy({
      by: ['meetingId'],
      where: { farmerId, meetingId: { in: rows.map((r) => r.id) } },
      _count: { _all: true },
      _min: { joinedAt: true },
      _max: { joinedAt: true },
    });
    const items = (await toMeetings(rows, now)).map((m) => {
      const j = joins.find((x) => x.meetingId === m.id);
      return {
        ...m,
        farmerJoins: { attempts: j?._count._all ?? 0, firstJoinedAt: j?._min.joinedAt ?? null, lastJoinedAt: j?._max.joinedAt ?? null },
      };
    });
    return paginated(items, total, q.page, q.limit);
  },
};
