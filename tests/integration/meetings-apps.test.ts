import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testZoom } from '../../src/modules/meetings/zoom';
import { prisma } from '../helpers/api';
import {
  call,
  createMeeting,
  day,
  distributor,
  farmer,
  get,
  inMinutes,
  makeWorld,
  meetingBody,
  setting,
  type World,
} from '../helpers/meetings';

/**
 * Step 16: the apps' meeting screens — Farmer App F8.1–F8.3 and Distributor App D13.1–D13.3: lists (Upcoming /
 * Past), details, the join window, join attempts and the 404 for meetings the caller is not in.
 */
let worldPromise: Promise<World> | undefined;
const world = () => (worldPromise ??= makeWorld({ tier: true }));

beforeAll(async () => {
  // Meetings near "now" in this file may sit next to each other.
  await setting('zoom.allowOverlap', true);
});
afterAll(async () => {
  await setting('zoom.allowOverlap', false);
  await setting('meetingsFarmer.pastListDays', 30);
  testZoom.reset();
});

/** Moves a meeting in time (the API only schedules future meetings). */
const shift = (id: string, startMs: number, minutes = 30) =>
  prisma.meeting.update({ where: { id }, data: { startAt: new Date(startMs), endAt: new Date(startMs + minutes * 60_000) } });

describe('Farmer app: meetings', () => {
  it('lists Upcoming / Past for the farmer only, details with the meeting ID and passcode, no link; 404 otherwise', async () => {
    const w = await world();
    const f = await farmer(w.village.id);
    const other = await farmer(w.village.id);
    const sel = { mode: 'SELECTED', profileIds: [f.id] };
    const later = await createMeeting(
      meetingBody('FARMER', { date: day(20), startTime: '11:00', title: 'Later meeting', hostName: 'Dr. Rao', audience: sel }),
    );
    const sooner = await createMeeting(
      meetingBody('FARMER', { date: day(10), startTime: '11:00', title: 'Sooner meeting', audience: sel }),
    );
    const done = await createMeeting(meetingBody('FARMER', { date: day(11), startTime: '11:00', title: 'Done meeting', audience: sel }));
    await shift(done.id, Date.now() - 5 * 86_400_000);
    const old = await createMeeting(meetingBody('FARMER', { date: day(12), startTime: '11:00', title: 'Old meeting', audience: sel }));
    await shift(old.id, Date.now() - 40 * 86_400_000);
    const gone = await createMeeting(
      meetingBody('FARMER', { date: day(13), startTime: '11:00', title: 'Gone meeting', type: 'ONE_TO_ONE', audience: sel }),
    );
    await call('post', `/meetings/${gone.id}/cancel`, { reason: 'Rain' });
    const notMine = await createMeeting(
      meetingBody('FARMER', { date: day(14), startTime: '11:00', audience: { mode: 'SELECTED', profileIds: [other.id] } }),
    );

    const up = await call('get', '/farmer/meetings?tab=UPCOMING', undefined, f.session!);
    expect(up.status).toBe(200);
    expect(up.body.data.map((m: { meetingId: string }) => m.meetingId)).toEqual([sooner.id, later.id]);
    expect(up.body.data[1]).toEqual({
      meetingId: later.id,
      title: 'Later meeting',
      type: 'GROUP',
      startAt: later.startAt,
      endAt: later.endAt,
      durationMin: 40,
      hostName: 'Dr. Rao',
      status: 'UPCOMING',
      canJoin: false,
      joinOpensAt: new Date(new Date(later.startAt as string).getTime() - 15 * 60_000).toISOString(),
      maxDurationMin: 40,
    });
    const past = await get<{ meetingId: string; status: string }[]>('/farmer/meetings?tab=PAST', f.session!);
    expect(past.map((m) => [m.meetingId, m.status])).toEqual([
      [gone.id, 'CANCELLED'],
      [done.id, 'COMPLETED'],
    ]);
    await setting('meetingsFarmer.pastListDays', 60);
    expect((await get<{ meetingId: string }[]>('/farmer/meetings?tab=PAST', f.session!)).map((m) => m.meetingId)).toContain(old.id);
    await setting('meetingsFarmer.pastListDays', 30);
    expect((await call('get', '/farmer/meetings', undefined, f.session!)).status).toBe(422);
    expect((await call('get', '/farmer/meetings?tab=UPCOMING&limit=51', undefined, f.session!)).status).toBe(422);

    const detail = await get<Record<string, unknown>>(`/farmer/meetings/${gone.id}`, f.session!);
    const n = gone.zoomMeetingId;
    expect(detail).toMatchObject({
      meetingId: gone.id,
      type: 'ONE_TO_ONE',
      status: 'CANCELLED',
      canJoin: false,
      agenda: 'Fertiliser schedule',
      zoomMeetingId: `${n.slice(0, 3)} ${n.slice(3, 7)} ${n.slice(7)}`,
      passcode: gone.passcode,
      cancellationReason: 'Rain',
    });
    expect(JSON.stringify(detail)).not.toContain(gone.joinUrl);
    expect((await call('get', `/farmer/meetings/${notMine.id}`, undefined, f.session!)).status).toBe(404);
    expect((await call('post', `/farmer/meetings/${notMine.id}/join`, undefined, f.session!)).status).toBe(404);
    // Only farmers.
    expect((await call('get', '/farmer/meetings?tab=UPCOMING')).status).toBe(403);
  });

  it('join: window, attempts, cancelled / ended / Zoom failure', async () => {
    const w = await world();
    const f = await farmer(w.village.id);
    const sel = { mode: 'SELECTED', profileIds: [f.id] };
    // Starts in 5 minutes: inside the farmer window (15 minutes).
    const soon = await createMeeting(meetingBody('FARMER', { ...inMinutes(5), audience: sel }));
    const list = await get<{ meetingId: string; canJoin: boolean; status: string }[]>('/farmer/meetings?tab=UPCOMING', f.session!);
    const item = list.find((m) => m.meetingId === soon.id)!;
    expect(item.canJoin).toBe(true);
    expect(['TODAY', 'UPCOMING']).toContain(item.status); // UPCOMING only when the start falls after midnight IST
    const join = await call('post', `/farmer/meetings/${soon.id}/join`, undefined, f.session!);
    expect(join.status, JSON.stringify(join.body)).toBe(200);
    expect(join.body.data).toEqual({
      joinMethod: 'SDK',
      sdkKey: 'TEST',
      signature: expect.stringMatching(/^SIMULATED\./),
      meetingNumber: soon.zoomMeetingId,
      passcode: soon.passcode,
      displayName: f.name,
      joinUrl: soon.joinUrl,
    });
    await call('post', `/farmer/meetings/${soon.id}/join`, undefined, f.session!);
    expect(await prisma.meetingJoinAttempt.count({ where: { meetingId: soon.id, farmerId: f.id, userId: f.userId! } })).toBe(2);
    // Zoom failure: 503, but the attempt is kept.
    testZoom.failNext('signature');
    const failed = await call('post', `/farmer/meetings/${soon.id}/join`, undefined, f.session!);
    expect(failed.status).toBe(503);
    expect(failed.body.error).toMatchObject({ code: 'THIRD_PARTY_ERROR', message: 'Could not connect to Zoom. Please try again.' });
    expect(await prisma.meetingJoinAttempt.count({ where: { meetingId: soon.id } })).toBe(3);
    const admin = await get<{ joinCount: number; joinedCount: number }>(`/meetings/${soon.id}`);
    expect(admin).toMatchObject({ joinCount: 3, joinedCount: 1 });

    // Before the window.
    const later = await createMeeting(meetingBody('FARMER', { ...inMinutes(60), audience: sel }));
    const early = await call('post', `/farmer/meetings/${later.id}/join`, undefined, f.session!);
    expect(early.status).toBe(409);
    expect(early.body.error.message).toMatch(/^Join opens at \d{1,2}:\d{2} (am|pm) IST$/);
    expect(await prisma.meetingJoinAttempt.count({ where: { meetingId: later.id } })).toBe(0);
    // Live: can join; ended: 409.
    await shift(later.id, Date.now() - 10 * 60_000);
    const live = await get<{ status: string; canJoin: boolean }>(`/farmer/meetings/${later.id}`, f.session!);
    expect(live).toMatchObject({ status: 'LIVE', canJoin: true });
    expect((await call('post', `/farmer/meetings/${later.id}/join`, undefined, f.session!)).status).toBe(200);
    await shift(later.id, Date.now() - 60 * 60_000);
    const ended = await call('post', `/farmer/meetings/${later.id}/join`, undefined, f.session!);
    expect(ended.status).toBe(409);
    expect(ended.body.error.message).toBe('This meeting has ended.');
    // Cancelled: MEETING_CANCELLED with the reason.
    const cancelled = await createMeeting(meetingBody('FARMER', { ...inMinutes(120), audience: sel }));
    await call('post', `/meetings/${cancelled.id}/cancel`, { reason: 'Heavy rain' });
    const c = await call('post', `/farmer/meetings/${cancelled.id}/join`, undefined, f.session!);
    expect(c.status).toBe(409);
    expect(c.body.error).toMatchObject({
      code: 'MEETING_CANCELLED',
      message: 'This meeting has been cancelled.',
      details: [{ field: 'cancellationReason', message: 'Heavy rain' }],
    });
  });
});

describe('Distributor app: meetings', () => {
  it('lists, details without join data, join window in minutes, display name; 404 otherwise', async () => {
    const w = await world();
    const d = await distributor(w);
    const other = await distributor(w);
    const sel = { mode: 'SELECTED', profileIds: [d.id] };
    const soon = await createMeeting(
      meetingBody('DISTRIBUTOR', { ...inMinutes(5), title: 'Sales review', hostName: 'Regional Manager', audience: sel }),
    );
    const later = await createMeeting(meetingBody('DISTRIBUTOR', { ...inMinutes(90), audience: sel }));
    const old = await createMeeting(meetingBody('DISTRIBUTOR', { date: day(15), startTime: '10:00', audience: sel }));
    await shift(old.id, Date.now() - 200 * 86_400_000);
    const notMine = await createMeeting(
      meetingBody('DISTRIBUTOR', { date: day(16), startTime: '10:00', audience: { mode: 'SELECTED', profileIds: [other.id] } }),
    );

    const up = await get<Record<string, unknown>[]>('/distributor/meetings', d.session);
    expect(up.map((m) => m.meetingId)).toEqual([soon.id, later.id]);
    expect(up[0]).toEqual({
      meetingId: soon.id,
      title: 'Sales review',
      type: 'GROUP',
      status: 'SCHEDULED',
      startAt: soon.startAt,
      endAt: soon.endAt,
      durationMin: 30,
      host: 'Regional Manager',
      canJoin: true,
      joinOpensAt: new Date(new Date(soon.startAt as string).getTime() - 10 * 60_000).toISOString(),
    });
    // Past: no day limit.
    expect(
      (await get<{ meetingId: string; status: string }[]>('/distributor/meetings?tab=PAST', d.session)).map((m) => [m.meetingId, m.status]),
    ).toEqual([[old.id, 'COMPLETED']]);
    const detail = await get<Record<string, unknown>>(`/distributor/meetings/${soon.id}`, d.session);
    expect(detail).toMatchObject({ meetingId: soon.id, agenda: 'Fertiliser schedule', cancellationReason: null });
    expect(detail).not.toHaveProperty('zoomMeetingId');
    expect(detail).not.toHaveProperty('passcode');
    expect(JSON.stringify(detail)).not.toContain(soon.joinUrl);
    expect((await call('get', `/distributor/meetings/${notMine.id}`, undefined, d.session)).status).toBe(404);

    const join = await call('post', `/distributor/meetings/${soon.id}/join`, undefined, d.session);
    expect(join.status, JSON.stringify(join.body)).toBe(200);
    expect(join.body.data).toMatchObject({
      meetingNumber: soon.zoomMeetingId,
      passcode: soon.passcode,
      displayName: d.name,
      joinUrl: soon.joinUrl,
    });
    expect(await prisma.meetingJoinAttempt.count({ where: { meetingId: soon.id, distributorId: d.id } })).toBe(1);
    const early = await call('post', `/distributor/meetings/${later.id}/join`, undefined, d.session);
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe('You can join 10 minutes before the start time.');
    // Participation shows the distributor as joined.
    const part = await get<{ profile: { id: string; tier: string }; status: string }[]>(`/meetings/${soon.id}/participation`);
    expect(part).toEqual([
      expect.objectContaining({ profile: expect.objectContaining({ id: d.id, tier: w.tier!.name }), status: 'JOINED', attempts: 1 }),
    ]);
    // Not a distributor.
    expect((await call('get', '/distributor/meetings')).status).toBe(403);
  });
});
