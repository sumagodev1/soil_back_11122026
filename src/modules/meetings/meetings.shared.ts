import type { Prisma, Meeting, MeetingApp, MeetingReminderKind } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { fullName, people, personOf, villagePaths } from '../farmers/farmers.shared';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import type { Audience } from '../notifications/notifications.validator';
import { zoomConfig } from './zoom';

/**
 * Pieces shared by the Admin Panel meetings, the apps' meeting screens and the reminder job (step 16): IST time
 * helpers, settings, derived status, the people a meeting targets, reminders and the admin response shapes
 * (frontend/src/api/meetings.api.ts).
 */
export const MEETING_ENTITY = 'meeting';
export const MeetingAudit = {
  CREATED: 'MEETING_CREATED',
  UPDATED: 'MEETING_UPDATED',
  CANCELLED: 'MEETING_CANCELLED',
  LINK_COPIED: 'MEETING_LINK_COPIED',
  PARTICIPATION_EXPORTED: 'MEETING_PARTICIPATION_EXPORTED',
} as const;

export const MeetingMsg = {
  CANCELLED: 'This meeting has been cancelled.',
  STARTED: 'This meeting has already started and can no longer be changed.',
  STALE: 'This meeting was changed by someone else. Reload it and try again.',
  ENDED: 'This meeting has ended.',
  OVERLAP: 'Another meeting is already scheduled at this time.',
  ONE_TO_ONE_LINK: 'Copy Meeting Link is available for one-to-one meetings only.',
  ZOOM_CREATE: 'Meeting could not be created in Zoom. Please try again.',
  ZOOM_UPDATE: 'Meeting could not be updated in Zoom. Please try again.',
  ZOOM_CANCEL: 'Meeting could not be cancelled in Zoom. Please try again.',
  ZOOM_JOIN: 'Could not connect to Zoom. Please try again.',
} as const;

// ── Time (India) ─────────────────────────────────────────────────────────────
const IST_MS = 330 * 60_000;
/** The instant of an IST date (YYYY-MM-DD) and time (HH:mm). */
export const istInstant = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`);
export const istDateOf = (d: Date) => todayIst(d);
export const istTimeOf = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(11, 16);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "05 Dec 2026" (IST). */
export function fmtDate(d: Date) {
  const [y, m, dd] = istDateOf(d).split('-');
  return `${dd} ${MONTHS[Number(m) - 1]} ${y}`;
}
/** "11:00 am" (IST). */
export function fmtTime(d: Date) {
  const [h, m] = istTimeOf(d).split(':').map(Number) as [number, number];
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}
/** "40 min", "1 h", "1 h 30 min". */
export function fmtDuration(min: number) {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const r = min % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}
/** "1 hour", "15 minutes", "1 hour 30 minutes". */
export function fmtStartsIn(min: number) {
  const h = Math.floor(min / 60);
  const r = min % 60;
  const hs = h ? `${h} hour${h === 1 ? '' : 's'}` : '';
  const ms = r ? `${r} minute${r === 1 ? '' : 's'}` : '';
  return [hs, ms].filter(Boolean).join(' ') || '0 minutes';
}
/** dd/mm/yyyy HH:mm (IST), for CSV files. */
export function fmtDmyHm(d: Date | null) {
  if (!d) return '';
  const [y, m, dd] = istDateOf(d).split('-');
  return `${dd}/${m}/${y} ${istTimeOf(d)}`;
}
/** Zoom style grouping: 11 digits "845 1234 5678", 10 "845 123 4567", 9 "845 123 456". */
export function groupedNumber(n: string) {
  if (n.length === 11) return `${n.slice(0, 3)} ${n.slice(3, 7)} ${n.slice(7)}`;
  if (n.length === 10) return `${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`;
  if (n.length === 9) return `${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`;
  return n;
}

// ── Settings ────────────────────────────────────────────────────────────────
export const FARMER_DURATIONS = [15, 30, 40];
export const LIMITS = {
  FARMER: { agendaMax: 500, hostMax: 60 },
  DISTRIBUTOR: { minDurationMinutes: 5, agendaMax: 1000, hostMin: 2, hostMax: 100 },
} as const;
const SETTING_PREFIX: Record<MeetingApp, string> = { FARMER: 'meetingsFarmer', DISTRIBUTOR: 'meetingsDistributor' };

/** Join window and reminder settings of one app. */
export async function appSettings(app: MeetingApp) {
  const p = SETTING_PREFIX[app];
  const [joinWindowMinutes, dayOfReminderTime, beforeStartReminderMinutes] = await Promise.all([
    getSetting<number>(`${p}.joinWindowMinutes`),
    getSetting<string>(`${p}.dayOfReminderTime`),
    getSetting<number>(`${p}.beforeStartReminderMinutes`),
  ]);
  return { joinWindowMinutes, dayOfReminderTime, beforeStartReminderMinutes };
}
export type AppSettings = Awaited<ReturnType<typeof appSettings>>;

export async function zoomPlan() {
  const [maxDurationMinutes, maxParticipants, allowOverlap] = await Promise.all([
    getSetting<number>('zoom.maxDurationMinutes'),
    getSetting<number>('zoom.maxParticipants'),
    getSetting<boolean>('zoom.allowOverlap'),
  ]);
  return { maxDurationMinutes, maxParticipants, allowOverlap };
}

/** MeetingsConfig: Zoom mode (banner), plan limits and per-app form rules. */
export async function meetingConfig() {
  const [plan, farmer, distributor] = await Promise.all([zoomPlan(), appSettings('FARMER'), appSettings('DISTRIBUTOR')]);
  return {
    zoom: zoomConfig(),
    ...plan,
    farmer: {
      durations: FARMER_DURATIONS.filter((d) => d <= plan.maxDurationMinutes),
      agendaMax: LIMITS.FARMER.agendaMax,
      hostMax: LIMITS.FARMER.hostMax,
      ...farmer,
    },
    distributor: { ...LIMITS.DISTRIBUTOR, ...distributor },
  };
}
export type MeetingsConfig = Awaited<ReturnType<typeof meetingConfig>>;

// ── Status ──────────────────────────────────────────────────────────────────
type Timed = Pick<Meeting, 'status' | 'startAt' | 'endAt'>;
export type DerivedStatus = 'SCHEDULED' | 'LIVE' | 'COMPLETED' | 'CANCELLED';
export function derivedStatus(m: Timed, now = new Date()): DerivedStatus {
  if (m.status === 'CANCELLED') return 'CANCELLED';
  if (now < m.startAt) return 'SCHEDULED';
  return now < m.endAt ? 'LIVE' : 'COMPLETED';
}
export const isTodayOf = (m: Timed, now = new Date()) => derivedStatus(m, now) === 'SCHEDULED' && istDateOf(m.startAt) === istDateOf(now);
export const canChangeOf = (m: Timed, now = new Date()) => m.status === 'SCHEDULED' && now < m.startAt;
/** The join window: from start − window until the end; never for a cancelled meeting. */
export function joinWindow(m: Timed, windowMinutes: number, now = new Date()) {
  const opensAt = new Date(m.startAt.getTime() - windowMinutes * 60_000);
  return { opensAt, canJoin: m.status !== 'CANCELLED' && now >= opensAt && now < m.endAt };
}

// ── People ──────────────────────────────────────────────────────────────────
export interface MeetingCandidate {
  id: string;
  code: string;
  name: string;
  mobile: string;
  place: string;
  tier: string | null;
}
export const distributorName = (d: { ownerName: string; businessName: string }) => `${d.ownerName} – ${d.businessName}`;

/** Farmers as MeetingCandidate, by id (deleted ones included). */
export async function farmerCandidates(ids: string[]) {
  const out = new Map<string, MeetingCandidate>();
  if (!ids.length) return out;
  const rows = await prisma.farmerProfile.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, code: true, firstName: true, lastName: true, mobile: true, villageId: true },
  });
  const paths = await villagePaths(rows.map((r) => r.villageId));
  for (const f of rows)
    out.set(f.id, { id: f.id, code: f.code, name: fullName(f), mobile: f.mobile, place: paths.get(f.villageId) ?? '', tier: null });
  return out;
}

/** Distributors as MeetingCandidate, by id: place = first area (by name) "+N". */
export async function distributorCandidates(ids: string[]) {
  const out = new Map<string, MeetingCandidate>();
  if (!ids.length) return out;
  const rows = await prisma.distributorProfile.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: {
      id: true,
      code: true,
      ownerName: true,
      businessName: true,
      mobile: true,
      tier: { select: { name: true } },
      areas: { select: { location: { select: { name: true } } } },
    },
  });
  for (const d of rows) {
    const names = d.areas.map((a) => a.location.name).sort((a, b) => a.localeCompare(b));
    const place = names.length ? `${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ''}` : '';
    out.set(d.id, { id: d.id, code: d.code, name: distributorName(d), mobile: d.mobile, place, tier: d.tier.name });
  }
  return out;
}
export const candidatesOf = (app: MeetingApp, ids: string[]) => (app === 'FARMER' ? farmerCandidates(ids) : distributorCandidates(ids));

/**
 * Users to notify about a meeting: the linked users of its targets whose profile is live and ACTIVE, with login
 * on, and whose user is active and not deleted. `profileIds` limits it to some targets.
 */
export async function meetingTargetUserIds(meetingId: string, db: Prisma.TransactionClient = prisma, profileIds?: string[]) {
  if (profileIds && !profileIds.length) return [];
  const only = profileIds ? { in: profileIds } : undefined;
  const rows = await db.meetingTarget.findMany({
    where: {
      meetingId,
      OR: [
        { farmerId: only, farmer: { deletedAt: null, status: 'ACTIVE', loginEnabled: true, userId: { not: null } } },
        { distributorId: only, distributor: { deletedAt: null, accountStatus: 'ACTIVE', loginEnabled: true, userId: { not: null } } },
      ],
    },
    select: { farmer: { select: { userId: true } }, distributor: { select: { userId: true } } },
  });
  const candidates = [...new Set(rows.map((r) => r.farmer?.userId ?? r.distributor?.userId).filter((x): x is string => !!x))];
  if (!candidates.length) return [];
  const live = await db.user.findMany({ where: { id: { in: candidates }, isActive: true, deletedAt: null }, select: { id: true } });
  return live.map((u) => u.id);
}

/** Template variables of a meeting notification. */
export function meetingVars(m: Pick<Meeting, 'title' | 'startAt' | 'durationMinutes' | 'hostName'>, extra: Record<string, string> = {}) {
  return {
    title: m.title,
    date: fmtDate(m.startAt),
    time: fmtTime(m.startAt),
    duration: fmtDuration(m.durationMinutes),
    host: m.hostName ?? '',
    ...extra,
  };
}
export const meetingLink = (meetingId: string) => ({ screen: 'MEETING_DETAILS', params: { meetingId } });
export const templateOf = (event: 'SCHEDULED' | 'TODAY' | 'STARTS_SOON' | 'RESCHEDULED' | 'CANCELLED', app: MeetingApp) =>
  `MEETING_${event}_${app}`;

// ── Reminders ───────────────────────────────────────────────────────────────
/**
 * Plans (upserts) both reminders of a meeting; called on create and whenever the start changes. `s` = the app's
 * settings (read before the transaction: settings are not read through `tx`).
 * DO = IST date(start) at the app's day-of time; B = start − before-start minutes.
 * DAY_OF is PENDING at DO only when the meeting is on a later IST day than now (same day: the scheduled /
 * rescheduled notice serves as the day-of reminder), DO < B and DO < start; otherwise SKIPPED.
 * BEFORE_START is PENDING at B only when B is still ahead; otherwise SKIPPED.
 */
export async function planReminders(
  tx: Prisma.TransactionClient,
  m: Pick<Meeting, 'id' | 'app' | 'startAt'>,
  s: Pick<AppSettings, 'dayOfReminderTime' | 'beforeStartReminderMinutes'>,
  now = new Date(),
) {
  const dayOf = istInstant(istDateOf(m.startAt), s.dayOfReminderTime);
  const before = new Date(m.startAt.getTime() - s.beforeStartReminderMinutes * 60_000);
  const dayOfDue = istDateOf(now) < istDateOf(m.startAt) && dayOf < before && dayOf < m.startAt;
  const plan: { kind: MeetingReminderKind; sendAt: Date; pending: boolean }[] = [
    { kind: 'DAY_OF', sendAt: dayOf, pending: dayOfDue },
    { kind: 'BEFORE_START', sendAt: before, pending: before > now },
  ];
  for (const r of plan) {
    const data = { sendAt: r.sendAt, status: r.pending ? ('PENDING' as const) : ('SKIPPED' as const), sentAt: null };
    await tx.meetingReminder.upsert({
      where: { meetingId_kind: { meetingId: m.id, kind: r.kind } },
      create: { meetingId: m.id, kind: r.kind, ...data },
      update: data,
    });
  }
}

// ── Admin response shapes ───────────────────────────────────────────────────
/** Join taps (all) and targeted profiles with at least one tap, per meeting. */
async function joinCounts(ids: string[]) {
  const joins = new Map<string, { joinCount: number; joinedCount: number }>();
  if (!ids.length) return joins;
  const [all, joined] = await Promise.all([
    prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT meeting_id::text AS id, count(*)::int AS n FROM sct_meeting_join_attempts
      WHERE meeting_id = ANY(${ids}::uuid[]) GROUP BY meeting_id`,
    prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT t.meeting_id::text AS id, count(*)::int AS n FROM sct_meeting_targets t
      WHERE t.meeting_id = ANY(${ids}::uuid[]) AND EXISTS (
        SELECT 1 FROM sct_meeting_join_attempts a WHERE a.meeting_id = t.meeting_id
          AND (a.farmer_id = t.farmer_id OR a.distributor_id = t.distributor_id))
      GROUP BY t.meeting_id`,
  ]);
  for (const id of ids) joins.set(id, { joinCount: 0, joinedCount: 0 });
  for (const r of all) joins.get(r.id)!.joinCount = r.n;
  for (const r of joined) joins.get(r.id)!.joinedCount = r.n;
  return joins;
}

/** Meeting rows (lists, the farmer record). */
export async function toMeetings(rows: Meeting[], now = new Date()) {
  const oneToOne = (app: MeetingApp) =>
    rows
      .filter((m) => m.type === 'ONE_TO_ONE' && m.app === app)
      .map((m) => (m.audience as Audience & { profileIds?: string[] }).profileIds?.[0]);
  const ids = (xs: (string | undefined)[]) => xs.filter((x): x is string => !!x);
  const [joins, users, farmers, distributors] = await Promise.all([
    joinCounts(rows.map((m) => m.id)),
    people(rows.map((m) => m.createdById)),
    farmerCandidates(ids(oneToOne('FARMER'))),
    distributorCandidates(ids(oneToOne('DISTRIBUTOR'))),
  ]);
  return rows.map((m) => {
    const pid = m.type === 'ONE_TO_ONE' ? (m.audience as { profileIds?: string[] }).profileIds?.[0] : undefined;
    return {
      id: m.id,
      app: m.app,
      type: m.type,
      title: m.title,
      agenda: m.agenda,
      startAt: m.startAt,
      endAt: m.endAt,
      date: istDateOf(m.startAt),
      startTime: istTimeOf(m.startAt),
      durationMinutes: m.durationMinutes,
      hostName: m.hostName,
      status: derivedStatus(m, now),
      isToday: isTodayOf(m, now),
      audienceLabel: m.audienceLabel,
      targetCount: m.targetCount,
      participant: pid ? ((m.app === 'FARMER' ? farmers : distributors).get(pid) ?? null) : null,
      joinCount: joins.get(m.id)?.joinCount ?? 0,
      joinedCount: joins.get(m.id)?.joinedCount ?? 0,
      zoomMeetingId: m.zoomMeetingId,
      zoomMode: m.zoomMode,
      createdBy: personOf(users, m.createdById),
      createdAt: m.createdAt,
      cancelledAt: m.cancelledAt,
    };
  });
}

/** Names behind the stored audience ids. */
export async function audienceRefs(app: MeetingApp, a: Audience) {
  const f = a.mode === 'FILTERED' ? a : null;
  const [locations, tiers, crops, profiles] = await Promise.all([
    f?.locationIds.length
      ? prisma.location.findMany({ where: { id: { in: f.locationIds } }, select: { id: true, name: true, code: true, level: true } })
      : [],
    f?.tierIds.length ? prisma.tier.findMany({ where: { id: { in: f.tierIds } }, select: { id: true, name: true } }) : [],
    f?.cropIds?.length ? prisma.crop.findMany({ where: { id: { in: f.cropIds } }, select: { id: true, name: true } }) : [],
    a.mode === 'SELECTED' ? candidatesOf(app, a.profileIds) : new Map<string, MeetingCandidate>(),
  ]);
  const order = <T extends { id: string }>(rows: T[], ids: string[]) =>
    ids.map((id) => rows.find((r) => r.id === id)).filter((x): x is T => !!x);
  return {
    locations: f ? order(locations, f.locationIds) : [],
    tiers: f ? order(tiers, f.tierIds) : [],
    crops: f ? order(crops, f.cropIds ?? []) : [],
    profiles: a.mode === 'SELECTED' ? a.profileIds.map((id) => profiles.get(id)).filter((x): x is MeetingCandidate => !!x) : [],
  };
}

/** "All farmers", "Pune, Satara · Sugarcane", "Ramesh Shinde (FRM-000123)", "12 selected distributors". */
export async function audienceLabel(app: MeetingApp, a: Audience) {
  const who = app === 'FARMER' ? 'farmers' : 'distributors';
  if (a.mode === 'ALL') return `All ${who}`;
  const refs = await audienceRefs(app, a);
  if (a.mode === 'SELECTED') {
    if (a.profileIds.length === 1 && refs.profiles[0]) return `${refs.profiles[0].name} (${refs.profiles[0].code})`.slice(0, 300);
    return `${a.profileIds.length} selected ${who}`;
  }
  const locs = refs.locations.map((l) => l.name);
  const parts = [
    locs.length ? `${locs.slice(0, 3).join(', ')}${locs.length > 3 ? ` +${locs.length - 3}` : ''}` : '',
    refs.tiers.map((t) => t.name).join(', '),
    refs.crops.map((c) => c.name).join(', '),
  ].filter(Boolean);
  return (parts.join(' · ') || `All ${who}`).slice(0, 300);
}

/** MeetingDetail: the row plus Zoom join data, audience, reminders and change info. */
export async function meetingDetail(id: string, now = new Date()) {
  const m = await prisma.meeting.findUniqueOrThrow({ where: { id }, include: { reminders: true } });
  const audience = m.audience as Audience;
  const [[row], refs, users] = await Promise.all([
    toMeetings([m], now),
    audienceRefs(m.app, audience),
    people([m.cancelledById, m.updatedById]),
  ]);
  const kinds: MeetingReminderKind[] = ['DAY_OF', 'BEFORE_START'];
  return {
    ...row!,
    passcode: m.passcode,
    joinUrl: m.joinUrl,
    audience,
    audienceRefs: refs,
    reminders: kinds
      .map((k) => m.reminders.find((r) => r.kind === k))
      .filter((r): r is NonNullable<typeof r> => !!r)
      .map((r) => ({ kind: r.kind, sendAt: r.sendAt, status: r.status, sentAt: r.sentAt })),
    cancelReason: m.cancelReason,
    cancelledBy: personOf(users, m.cancelledById),
    updatedBy: personOf(users, m.updatedById),
    updatedAt: m.updatedAt,
    canChange: canChangeOf(m, now),
  };
}

/** Locks the meeting row for the rest of the transaction (after the advisory lock) and returns it. */
export async function lockMeeting(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_meetings WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.meeting.findUniqueOrThrow({ where: { id } });
}
/** Every create / edit / cancel takes this lock first (one Zoom host account: one change at a time). */
export const lockMeetings = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('sct_meetings'))`;
