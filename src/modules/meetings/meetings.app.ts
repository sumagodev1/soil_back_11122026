import type { Meeting, MeetingApp, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { AppError, ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { fullName } from '../farmers/farmers.shared';
import { getSetting } from '../settings/settings.service';
import {
  appSettings,
  derivedStatus,
  distributorName,
  fmtTime,
  groupedNumber,
  isTodayOf,
  joinWindow,
  MeetingMsg,
  zoomPlan,
} from './meetings.shared';
import type { AppMeetingsQuery } from './meetings.validator';
import { driverFor } from './zoom';

/**
 * The apps' meeting screens (Farmer App Module 13 / F8.1–F8.3; Distributor App Module 16 / D13.1–D13.3): only
 * meetings the caller's profile is a target of (404 otherwise). The host start link is never returned; the
 * distributor app gets no meeting ID / passcode / link in its details (D13.2), only through Join.
 */
type Own = { app: MeetingApp; profileId: string };

const targetWhere = (o: Own): Prisma.MeetingWhereInput => ({
  app: o.app,
  targets: { some: o.app === 'FARMER' ? { farmerId: o.profileId } : { distributorId: o.profileId } },
});

async function targeted(o: Own, id: string) {
  const m = await prisma.meeting.findFirst({ where: { id, ...targetWhere(o) } });
  if (!m) throw new NotFoundError('Meeting');
  return m;
}

/** Farmer app status: UPCOMING (scheduled, not today), TODAY, LIVE, COMPLETED, CANCELLED. */
function farmerStatus(m: Meeting, now: Date) {
  const s = derivedStatus(m, now);
  return s === 'SCHEDULED' ? (isTodayOf(m, now) ? 'TODAY' : 'UPCOMING') : s;
}

async function item(o: Own, m: Meeting, now: Date, ctx: { windowMinutes: number; maxDurationMin: number }) {
  const w = joinWindow(m, ctx.windowMinutes, now);
  const common = {
    meetingId: m.id,
    title: m.title,
    type: m.type,
    startAt: m.startAt,
    endAt: m.endAt,
    durationMin: m.durationMinutes,
    canJoin: w.canJoin,
    joinOpensAt: w.opensAt,
  };
  if (o.app === 'FARMER') return { ...common, hostName: m.hostName, status: farmerStatus(m, now), maxDurationMin: ctx.maxDurationMin };
  return { ...common, host: m.hostName, status: derivedStatus(m, now) };
}

async function context(app: MeetingApp) {
  const [s, plan] = await Promise.all([appSettings(app), zoomPlan()]);
  return { windowMinutes: s.joinWindowMinutes, maxDurationMin: plan.maxDurationMinutes };
}

export const meetingsAppService = {
  /**
   * UPCOMING: not cancelled and not ended, start ascending. PAST: ended or cancelled, start descending (farmers:
   * started within Settings → meetingsFarmer.pastListDays days; distributors: no limit).
   */
  async list(o: Own, q: AppMeetingsQuery) {
    const now = new Date();
    const and: Prisma.MeetingWhereInput[] = [targetWhere(o)];
    if (q.tab === 'UPCOMING') and.push({ status: 'SCHEDULED', endAt: { gt: now } });
    else {
      and.push({ OR: [{ status: 'CANCELLED' }, { endAt: { lte: now } }] });
      if (o.app === 'FARMER') {
        const days = await getSetting<number>('meetingsFarmer.pastListDays');
        and.push({ startAt: { gte: new Date(now.getTime() - days * 86_400_000) } });
      }
    }
    const where: Prisma.MeetingWhereInput = { AND: and };
    const dir = q.tab === 'UPCOMING' ? 'asc' : 'desc';
    const [rows, total, ctx] = await Promise.all([
      prisma.meeting.findMany({ where, orderBy: [{ startAt: dir }, { id: 'asc' }], skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.meeting.count({ where }),
      context(o.app),
    ]);
    return paginated(await Promise.all(rows.map((m) => item(o, m, now, ctx))), total, q.page, q.limit);
  },

  /** Farmer: + agenda, meeting ID ("845 1234 5678"), passcode, cancellation reason. Distributor: + agenda, reason. */
  async get(o: Own, id: string) {
    const m = await targeted(o, id);
    const base = await item(o, m, new Date(), await context(o.app));
    if (o.app === 'FARMER')
      return {
        ...base,
        agenda: m.agenda,
        zoomMeetingId: groupedNumber(m.zoomMeetingId),
        passcode: m.passcode,
        cancellationReason: m.cancelReason,
      };
    return { ...base, agenda: m.agenda, cancellationReason: m.cancelReason };
  },

  /**
   * Join: targeted (404), not cancelled (409 MEETING_CANCELLED), inside the join window (409 before it / after the
   * end). Records a join attempt (kept even when Zoom then fails), then returns the Meeting SDK signature
   * (joinMethod SDK) or, when the Meeting SDK app is not configured, null sdkKey / signature (joinMethod LINK: the
   * app opens joinUrl in the Zoom app or browser).
   */
  async join(o: Own & { userId: string }, id: string) {
    const m = await targeted(o, id);
    if (m.status === 'CANCELLED')
      throw new AppError(
        409,
        'MEETING_CANCELLED',
        MeetingMsg.CANCELLED,
        m.cancelReason ? [{ field: 'cancellationReason', message: m.cancelReason }] : [],
      );
    const now = new Date();
    const { joinWindowMinutes } = await appSettings(o.app);
    const w = joinWindow(m, joinWindowMinutes, now);
    if (now < w.opensAt)
      throw new ConflictError(
        o.app === 'FARMER' ? `Join opens at ${fmtTime(w.opensAt)} IST` : `You can join ${joinWindowMinutes} minutes before the start time.`,
      );
    if (now >= m.endAt) throw new ConflictError(MeetingMsg.ENDED);
    await prisma.meetingJoinAttempt.create({
      data: {
        meetingId: m.id,
        userId: o.userId,
        ...(o.app === 'FARMER' ? { farmerId: o.profileId } : { distributorId: o.profileId }),
      },
    });
    let sig: { sdkKey: string; signature: string } | null;
    try {
      sig = driverFor(m.zoomMode).joinSignature(m.zoomMeetingId);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(503, 'THIRD_PARTY_ERROR', MeetingMsg.ZOOM_JOIN);
    }
    let displayName: string;
    if (o.app === 'FARMER') {
      const f = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: o.profileId }, select: { firstName: true, lastName: true } });
      displayName = fullName(f);
    } else {
      const d = await prisma.distributorProfile.findUniqueOrThrow({
        where: { id: o.profileId },
        select: { ownerName: true, businessName: true },
      });
      displayName = distributorName(d);
    }
    return {
      joinMethod: sig ? ('SDK' as const) : ('LINK' as const),
      sdkKey: sig?.sdkKey ?? null,
      signature: sig?.signature ?? null,
      meetingNumber: m.zoomMeetingId,
      passcode: m.passcode,
      displayName,
      joinUrl: m.joinUrl,
    };
  },
};
