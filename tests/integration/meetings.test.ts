import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testZoom } from '../../src/modules/meetings/zoom';
import { createUser, prisma } from '../helpers/api';
import {
  call,
  createMeeting,
  day,
  distributor,
  farmer,
  get,
  makeWorld,
  meetingBody,
  notes,
  ok,
  plant,
  setting,
  slots,
  type MeetingDetail,
  type World,
} from '../helpers/meetings';

/**
 * Step 16: Admin Panel meetings (§10.1, DA27–DA28): scheduling rules, audience, overlap across apps, capacity,
 * Zoom failures, edit / reschedule, cancel, Copy Meeting Link, participation and CSV, OWN scope, the farmer
 * record's Meetings tab, and the crop filter of admin messages.
 */
let worldPromise: Promise<World> | undefined;
const world = () => (worldPromise ??= makeWorld({ tier: true }));
const slot = slots(40);

beforeAll(async () => {
  // Most tests use their own far-future slots; overlap is switched on only where it is tested.
  await setting('zoom.allowOverlap', true);
});
afterAll(async () => {
  await setting('zoom.allowOverlap', false);
  await setting('zoom.maxParticipants', 100);
  await setting('zoom.maxDurationMinutes', 40);
  testZoom.reset();
});

const fieldErrors = (res: { body: { error?: { details?: { field: string; message: string }[] } } }) =>
  Object.fromEntries((res.body.error?.details ?? []).map((d) => [d.field, d.message]));
const filtered = (extra: Record<string, string[]> = {}) => ({ mode: 'FILTERED', locationIds: [], tierIds: [], cropIds: [], ...extra });

describe('Meetings: options, candidates and audience preview', () => {
  it('config, audience options, candidates (active with app login only) and preview with the crop filter', async () => {
    const w = await world();
    const config = await get<{
      zoom: { mode: string; configured: boolean; missing: string[] };
      maxDurationMinutes: number;
      maxParticipants: number;
      farmer: { durations: number[]; agendaMax: number; joinWindowMinutes: number };
      distributor: { minDurationMinutes: number; hostMin: number; joinWindowMinutes: number; beforeStartReminderMinutes: number };
    }>('/meetings/config');
    expect(config.zoom.mode).toBe('TEST');
    expect(config).toMatchObject({ maxDurationMinutes: 40, maxParticipants: 100 });
    expect(config.farmer).toMatchObject({ durations: [15, 30, 40], agendaMax: 500, joinWindowMinutes: 15 });
    expect(config.distributor).toMatchObject({ minDurationMinutes: 5, hostMin: 2, joinWindowMinutes: 10, beforeStartReminderMinutes: 15 });
    await setting('zoom.maxDurationMinutes', 30);
    expect((await get<{ farmer: { durations: number[] } }>('/meetings/config')).farmer.durations).toEqual([15, 30]);
    await setting('zoom.maxDurationMinutes', 40);

    const farmerOpts = await get<{ crops: { id: string }[]; tiers: unknown[] }>('/meetings/audience-options?app=FARMER');
    expect(farmerOpts.crops.map((c) => c.id)).toContain(w.crop.id);
    expect(farmerOpts.tiers).toEqual([]);
    const distOpts = await get<{ crops: unknown[]; tiers: { id: string }[] }>('/meetings/audience-options?app=DISTRIBUTOR');
    expect(distOpts.tiers.map((t) => t.id)).toContain(w.tier!.id);
    expect(distOpts.crops).toEqual([]);
    expect((await call('get', '/meetings/audience-options')).status).toBe(422);

    const withLogin = await farmer(w.village.id, { firstName: `Cand${w.s}` });
    const noLogin = await farmer(w.village.id, { firstName: `Cand${w.s}`, login: false });
    const suspended = await farmer(w.village.id, { firstName: `Cand${w.s}` });
    await prisma.farmerProfile.update({ where: { id: suspended.id }, data: { status: 'SUSPENDED' } });
    const res = await call('get', `/meetings/candidates?app=FARMER&search=Cand${w.s}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      {
        id: withLogin.id,
        code: withLogin.code,
        name: withLogin.name,
        mobile: expect.any(String),
        place: expect.stringContaining('MVillageA'),
        tier: null,
      },
    ]);
    expect(res.body.meta.total).toBe(1);
    expect(noLogin.id).not.toBe(withLogin.id);
    const d = await distributor(w);
    const dc = await get<{ id: string; name: string; tier: string; place: string }[]>(
      `/meetings/candidates?app=DISTRIBUTOR&search=${d.code}`,
    );
    expect(dc).toEqual([{ id: d.id, code: d.code, name: d.name, mobile: expect.any(String), place: w.district.name, tier: w.tier!.name }]);
    expect((await call('get', '/meetings/candidates?app=FARMER&limit=51')).status).toBe(422);

    // Crop filter: only farmers with an ACTIVE live plantation of the crop (AND the location).
    const grower = await farmer(w.village2.id);
    await plant(w, grower);
    const other = await farmer(w.village2.id);
    expect(other.id).toBeTruthy();
    const preview = (
      await call('post', '/meetings/audience-preview', {
        app: 'FARMER',
        audience: filtered({ locationIds: [w.village2.id], cropIds: [w.crop.id] }),
      })
    ).body.data;
    expect(preview).toEqual({ matched: 1, reachable: 1, withoutLogin: 0, maxParticipants: 100, overCapacity: false });
    const byVillage = await call('post', '/meetings/audience-preview', {
      app: 'FARMER',
      audience: filtered({ locationIds: [w.village2.id] }),
    });
    expect(byVillage.body.data).toMatchObject({ matched: 2, reachable: 2 });
    // Per-app audience rules.
    const tiersForFarmers = await call('post', '/meetings/audience-preview', {
      app: 'FARMER',
      audience: filtered({ tierIds: [w.tier!.id] }),
    });
    expect(fieldErrors(tiersForFarmers)).toMatchObject({ 'body.audience.tierIds': 'Roles apply to distributors only.' });
    const cropsForDist = await call('post', '/meetings/audience-preview', {
      app: 'DISTRIBUTOR',
      audience: filtered({ cropIds: [w.crop.id] }),
    });
    expect(fieldErrors(cropsForDist)).toMatchObject({ 'body.audience.cropIds': 'Crops apply to farmers only.' });
    const empty = await call('post', '/meetings/audience-preview', { app: 'FARMER', audience: filtered() });
    expect(fieldErrors(empty)).toMatchObject({ 'body.audience': 'Choose at least one filter.' });
  });
});

describe('Meetings: scheduling', () => {
  it('validates every field per app', async () => {
    const w = await world();
    const f = await farmer(w.village.id);
    const noLogin = await farmer(w.village.id, { login: false });
    const s = slot();
    const send = (body: Record<string, unknown>) => call('post', '/meetings', body);
    const sel = { mode: 'SELECTED', profileIds: [f.id] };

    const shortTitle = await send(meetingBody('FARMER', { ...s, title: 'Hi', audience: sel }));
    expect(fieldErrors(shortTitle)).toEqual({ 'body.title': 'Enter a title (5–100 characters).' });
    const bad = await send(
      meetingBody('FARMER', { ...s, agenda: 'x'.repeat(501), durationMinutes: 25, hostName: 'h'.repeat(61), audience: sel }),
    );
    expect(bad.status).toBe(422);
    expect(fieldErrors(bad)).toMatchObject({
      'body.agenda': 'Agenda: at most 500 characters',
      'body.durationMinutes': 'Choose 15, 30 or 40 minutes.',
      'body.hostName': 'Host name: at most 60 characters',
    });
    const dist = await send(
      meetingBody('DISTRIBUTOR', { ...s, durationMinutes: 45, hostName: 'X', audience: filtered({ locationIds: [w.district.id] }) }),
    );
    expect(fieldErrors(dist)).toMatchObject({
      'body.durationMinutes': 'Duration must be 5 to 40 minutes.',
      'body.hostName': 'Enter the host / speaker name (2–100 characters).',
    });
    const past = await send(meetingBody('FARMER', { date: day(-1), startTime: '10:00', audience: sel }));
    expect(fieldErrors(past)).toMatchObject({ 'body.date': 'Choose today or a later date.' });
    const earlier = await send(meetingBody('FARMER', { date: day(0), startTime: '00:00', audience: sel }));
    expect(fieldErrors(earlier)).toMatchObject({ 'body.startTime': 'Start time must be later than now.' });
    const oneOfTwo = await send(
      meetingBody('FARMER', { ...s, type: 'ONE_TO_ONE', audience: { mode: 'SELECTED', profileIds: [f.id, noLogin.id] } }),
    );
    expect(fieldErrors(oneOfTwo)).toMatchObject({ 'body.audience': 'Choose exactly one farmer.' });
    const oneAll = await send(meetingBody('DISTRIBUTOR', { ...s, type: 'ONE_TO_ONE', audience: { mode: 'ALL' } }));
    expect(fieldErrors(oneAll)).toMatchObject({ 'body.audience': 'Choose exactly one distributor.' });
    const noApp = await send(meetingBody('FARMER', { ...s, type: 'ONE_TO_ONE', audience: { mode: 'SELECTED', profileIds: [noLogin.id] } }));
    expect(fieldErrors(noApp)).toEqual({ 'body.audience.profileIds': 'This farmer is not active or has no app login.' });
    const nobody = await send(meetingBody('FARMER', { ...s, audience: { mode: 'SELECTED', profileIds: [w.village.id] } }));
    expect(fieldErrors(nobody)).toEqual({ 'body.audience': 'No farmers match this audience.' });
    const noDist = await send(meetingBody('DISTRIBUTOR', { ...s, audience: { mode: 'SELECTED', profileIds: [f.id] } }));
    expect(fieldErrors(noDist)).toEqual({ 'body.audience': 'No distributors match this audience.' });
    const extra = await send({ ...meetingBody('FARMER', { ...s, audience: sel }), zoomMode: 'ZOOM' });
    expect(extra.status).toBe(422);
    expect(await prisma.meeting.count({ where: { title: 'Hi' } })).toBe(0);
  });

  it('schedules a group meeting: Zoom, snapshot, label, reminders, notifications, audit; no host link anywhere', async () => {
    const w = await world();
    const grower = await farmer(w.village.id);
    await plant(w, grower);
    const growerNoLogin = await farmer(w.village.id, { login: false });
    await prisma.plantation.create({
      data: {
        farmerId: growerNoLogin.id,
        farmId: (await prisma.farm.findFirstOrThrow({ where: { farmerId: grower.id } })).id,
        cropId: w.crop.id,
        seasonId: w.season.id,
        plantationDate: new Date(`${day(-5)}T00:00:00Z`),
        area: 1,
      },
    });
    const outsider = await farmer(w.village.id);
    testZoom.reset();
    const s = { date: day(46), startTime: '11:00' };
    const m = await createMeeting(
      meetingBody('FARMER', { ...s, hostName: 'Dr. Patil', audience: filtered({ locationIds: [w.village.id], cropIds: [w.crop.id] }) }),
    );
    expect(m).toMatchObject({
      app: 'FARMER',
      type: 'GROUP',
      status: 'SCHEDULED',
      isToday: false,
      date: s.date,
      startTime: s.startTime,
      durationMinutes: 40,
      hostName: 'Dr. Patil',
      audienceLabel: `${w.village.name} · ${w.crop.name}`,
      targetCount: 2,
      participant: null,
      joinCount: 0,
      joinedCount: 0,
      zoomMode: 'TEST',
      canChange: true,
      audience: { mode: 'FILTERED', locationIds: [w.village.id], tierIds: [], cropIds: [w.crop.id] },
      audienceRefs: {
        locations: [{ id: w.village.id, name: w.village.name, level: 'VILLAGE' }],
        crops: [{ id: w.crop.id, name: w.crop.name }],
      },
    });
    expect(new Date(m.startAt as string).toISOString()).toBe(new Date(`${s.date}T${s.startTime}:00+05:30`).toISOString());
    expect(m.zoomMeetingId).toMatch(/^9\d{10}$/);
    expect(m.joinUrl).toContain('.invalid/j/');
    expect(JSON.stringify(m)).not.toMatch(/start_url|startUrl/);
    expect(testZoom.calls).toEqual([
      {
        op: 'create',
        meetingNumber: m.zoomMeetingId,
        input: { topic: 'Crop nutrition webinar', agenda: 'Fertiliser schedule', startAt: expect.any(Date), durationMinutes: 40 },
      },
    ]);
    expect(m.reminders).toEqual([
      { kind: 'DAY_OF', sendAt: new Date(`${s.date}T08:00:00+05:30`).toISOString(), status: 'PENDING', sentAt: null },
      { kind: 'BEFORE_START', sendAt: new Date(`${s.date}T10:00:00+05:30`).toISOString(), status: 'PENDING', sentAt: null },
    ]);
    const targets = await prisma.meetingTarget.findMany({ where: { meetingId: m.id } });
    expect(targets.map((t) => t.farmerId).sort()).toEqual([grower.id, growerNoLogin.id].sort());
    const n = await notes(grower.userId!, 'MEETING_SCHEDULED_FARMER');
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ title: 'New Meeting', deepLink: { screen: 'MEETING_DETAILS', params: { meetingId: m.id } } });
    expect(n[0]!.message).toMatch(/^New Meeting: Crop nutrition webinar on \d{2} [A-Z][a-z]{2} \d{4} at \d{1,2}:\d{2} (am|pm)$/);
    expect(n[0]!.message).not.toContain(m.passcode);
    expect(await notes(outsider.userId!, 'MEETING_SCHEDULED_FARMER')).toHaveLength(0);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'MEETING_CREATED', entityId: m.id } });
    expect(JSON.stringify(audit)).not.toContain(m.passcode);
    expect(JSON.stringify(audit)).not.toContain(m.joinUrl);
    // Selected / all labels.
    const two = await createMeeting(
      meetingBody('FARMER', { ...slot(), audience: { mode: 'SELECTED', profileIds: [grower.id, outsider.id] } }),
    );
    expect(two.audienceLabel).toBe('2 selected farmers');
    const one = await createMeeting(
      meetingBody('FARMER', { ...slot(), type: 'ONE_TO_ONE', audience: { mode: 'SELECTED', profileIds: [grower.id] } }),
    );
    expect(one).toMatchObject({ audienceLabel: `${grower.name} (${grower.code})`, participant: { id: grower.id, code: grower.code } });
    const d = await distributor(w);
    const dm = await createMeeting(
      meetingBody('DISTRIBUTOR', { ...slot(), audience: filtered({ locationIds: [w.district.id], tierIds: [w.tier!.id] }) }),
    );
    expect(dm).toMatchObject({ audienceLabel: `${w.district.name} · ${w.tier!.name}`, hostName: 'Dr. Patil' });
    expect((await notes(d.userId, 'MEETING_SCHEDULED_DISTRIBUTOR')).length).toBeGreaterThanOrEqual(1);
  });

  it('refuses overlapping meetings across both apps unless Settings allow it', async () => {
    const w = await world();
    const f = await farmer(w.village.id);
    const d = await distributor(w);
    const at = { date: day(300), startTime: '10:00' };
    await setting('zoom.allowOverlap', false);
    try {
      const first = await createMeeting(meetingBody('FARMER', { ...at, audience: { mode: 'SELECTED', profileIds: [f.id] } }));
      const clash = await call(
        'post',
        '/meetings',
        meetingBody('DISTRIBUTOR', { date: at.date, startTime: '10:30', audience: { mode: 'SELECTED', profileIds: [d.id] } }),
      );
      expect(clash.status).toBe(409);
      expect(clash.body.error).toMatchObject({ code: 'MEETING_OVERLAP', message: 'Another meeting is already scheduled at this time.' });
      // Starting exactly at the end does not overlap.
      const after = await createMeeting(
        meetingBody('DISTRIBUTOR', { date: at.date, startTime: '10:40', audience: { mode: 'SELECTED', profileIds: [d.id] } }),
      );
      // Editing into the other one's time is refused too; a cancelled meeting frees its slot.
      const move = await call('put', `/meetings/${after.id}`, {
        ...meetingBody('DISTRIBUTOR', { date: at.date, startTime: '10:20', audience: { mode: 'SELECTED', profileIds: [d.id] } }),
        app: undefined,
        type: undefined,
      });
      expect(move.status).toBe(409);
      expect((await call('post', `/meetings/${first.id}/cancel`, {})).status).toBe(200);
      const freed = await call(
        'post',
        '/meetings',
        meetingBody('DISTRIBUTOR', { date: at.date, startTime: '10:00', audience: { mode: 'SELECTED', profileIds: [d.id] } }),
      );
      expect(freed.status, JSON.stringify(freed.body)).toBe(201);
    } finally {
      await setting('zoom.allowOverlap', true);
    }
  });

  it('warns about capacity (409 OVER_CAPACITY) and schedules when confirmed', async () => {
    const w = await world();
    const a = await farmer(w.village2.id);
    const b = await farmer(w.village2.id);
    await setting('zoom.maxParticipants', 2);
    try {
      const body = meetingBody('FARMER', { ...slot(), audience: { mode: 'SELECTED', profileIds: [a.id, b.id] } });
      const res = await call('post', '/meetings', body);
      expect(res.status).toBe(409);
      expect(res.body.error).toEqual({
        code: 'OVER_CAPACITY',
        message:
          'This audience has 2 farmers – more than the Zoom limit of 2 participants including the host. Reduce the audience or confirm to schedule anyway.',
        details: [
          { field: 'audienceCount', message: '2' },
          { field: 'maxParticipants', message: '2' },
        ],
        requestId: expect.any(String),
      });
      const preview = (await call('post', '/meetings/audience-preview', { app: 'FARMER', audience: body.audience })).body.data;
      expect(preview.overCapacity).toBe(true);
      const m = await createMeeting({ ...body, confirmOverCapacity: true });
      expect(m.targetCount).toBe(2);
      // Edit checks it as well.
      const edit = await call('put', `/meetings/${m.id}`, { ...body, app: undefined, type: undefined, title: 'Crop nutrition webinar 2' });
      expect(edit.status).toBe(409);
      expect(edit.body.error.code).toBe('OVER_CAPACITY');
    } finally {
      await setting('zoom.maxParticipants', 100);
    }
  });

  it('a Zoom failure saves nothing (create), changes nothing (edit, cancel)', async () => {
    const w = await world();
    const f = await farmer(w.village.id);
    const body = meetingBody('FARMER', { ...slot(), title: `Zoom fails ${w.s}`, audience: { mode: 'SELECTED', profileIds: [f.id] } });
    testZoom.reset();
    testZoom.failNext('create');
    const res = await call('post', '/meetings', body);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ code: 'THIRD_PARTY_ERROR', message: 'Meeting could not be created in Zoom. Please try again.' });
    expect(await prisma.meeting.count({ where: { title: `Zoom fails ${w.s}` } })).toBe(0);
    expect(await notes(f.userId!, 'MEETING_SCHEDULED_FARMER')).toHaveLength(0);

    const m = await createMeeting(body);
    testZoom.failNext('update');
    const edit = await call('put', `/meetings/${m.id}`, { ...body, app: undefined, type: undefined, title: 'Renamed meeting' });
    expect(edit.status).toBe(503);
    expect(edit.body.error.message).toBe('Meeting could not be updated in Zoom. Please try again.');
    expect((await get<MeetingDetail>(`/meetings/${m.id}`)).title).toBe(body.title);
    testZoom.failNext('delete');
    const cancel = await call('post', `/meetings/${m.id}/cancel`, {});
    expect(cancel.status).toBe(503);
    expect(cancel.body.error.message).toBe('Meeting could not be cancelled in Zoom. Please try again.');
    expect((await get<MeetingDetail>(`/meetings/${m.id}`)).status).toBe('SCHEDULED');
    testZoom.reset();
  });
});

describe('Meetings: edit, cancel, link', () => {
  it('edit / reschedule: Zoom patched, audience diff, notifications per group, reminders re-planned, attempts kept', async () => {
    const w = await world();
    const [f1, f2, f3] = [await farmer(w.village.id), await farmer(w.village.id), await farmer(w.village.id)];
    const s = slot();
    const base = { title: 'Soil health meeting', agenda: 'Agenda one', ...s, durationMinutes: 30, hostName: null };
    const m = await createMeeting(meetingBody('FARMER', { ...base, audience: { mode: 'SELECTED', profileIds: [f1.id, f2.id] } }));
    await prisma.meetingJoinAttempt.create({ data: { meetingId: m.id, farmerId: f1.id, userId: f1.userId! } });
    testZoom.reset();
    const s2 = { date: day(41 + 30), startTime: '15:00' };
    const upd = await call('put', `/meetings/${m.id}`, {
      ...base,
      ...s2,
      audience: { mode: 'SELECTED', profileIds: [f2.id, f3.id] },
      expectedUpdatedAt: m.updatedAt,
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    const u = upd.body.data as MeetingDetail;
    expect(u).toMatchObject({
      date: s2.date,
      startTime: '15:00',
      targetCount: 2,
      joinCount: 1,
      joinedCount: 0,
      audienceLabel: '2 selected farmers',
    });
    expect(u.reminders.find((r) => r.kind === 'DAY_OF')!.sendAt).toBe(new Date(`${s2.date}T08:00:00+05:30`).toISOString());
    expect(u.reminders.find((r) => r.kind === 'BEFORE_START')!.sendAt).toBe(new Date(`${s2.date}T14:00:00+05:30`).toISOString());
    expect(testZoom.calls.map((c) => c.op)).toEqual(['update']);
    expect((await prisma.meetingTarget.findMany({ where: { meetingId: m.id } })).map((t) => t.farmerId).sort()).toEqual(
      [f2.id, f3.id].sort(),
    );
    expect(await prisma.meetingJoinAttempt.count({ where: { meetingId: m.id } })).toBe(1);
    expect(await notes(f1.userId!, 'MEETING_RESCHEDULED_FARMER')).toHaveLength(0);
    expect(await notes(f2.userId!, 'MEETING_RESCHEDULED_FARMER')).toHaveLength(1);
    expect((await notes(f2.userId!, 'MEETING_RESCHEDULED_FARMER'))[0]!.message).toMatch(/^Soil health meeting is now on .+ at 3:00 pm$/);
    expect(await notes(f3.userId!, 'MEETING_SCHEDULED_FARMER')).toHaveLength(1);
    expect(await notes(f3.userId!, 'MEETING_RESCHEDULED_FARMER')).toHaveLength(0);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'MEETING_UPDATED', entityId: m.id } });
    expect(audit.oldValues).toMatchObject({ title: 'Soil health meeting', targetCount: 2 });

    // Agenda only: Zoom updated, nobody notified. Host only: no Zoom call, kept targets told.
    testZoom.reset();
    const again = { ...base, ...s2, audience: { mode: 'SELECTED', profileIds: [f2.id, f3.id] } };
    expect((await call('put', `/meetings/${m.id}`, { ...again, agenda: 'Agenda two' })).status).toBe(200);
    expect(testZoom.calls.map((c) => c.op)).toEqual(['update']);
    expect(await notes(f2.userId!, 'MEETING_RESCHEDULED_FARMER')).toHaveLength(1);
    testZoom.reset();
    expect((await call('put', `/meetings/${m.id}`, { ...again, agenda: 'Agenda two', hostName: 'Mr. Joshi' })).status).toBe(200);
    expect(testZoom.calls).toEqual([]);
    expect(await notes(f2.userId!, 'MEETING_RESCHEDULED_FARMER')).toHaveLength(2);

    // Stale copy, app / type in the body.
    const stale = await call('put', `/meetings/${m.id}`, { ...again, expectedUpdatedAt: m.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('This meeting was changed by someone else. Reload it and try again.');
    expect((await call('put', `/meetings/${m.id}`, { ...again, app: 'FARMER' })).status).toBe(422);
    expect((await call('put', `/meetings/${m.id}`, { ...again, type: 'ONE_TO_ONE' })).status).toBe(422);
    expect((await call('put', `/meetings/00000000-0000-4000-8000-000000000000`, again)).status).toBe(404);

    // Started: no more changes.
    await prisma.meeting.update({
      where: { id: m.id },
      data: { startAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 1_740_000) },
    });
    const started = await call('put', `/meetings/${m.id}`, again);
    expect(started.status).toBe(409);
    expect(started.body.error.message).toBe('This meeting has already started and can no longer be changed.');
    expect((await call('post', `/meetings/${m.id}/cancel`, {})).status).toBe(409);
    expect((await get<MeetingDetail>(`/meetings/${m.id}`)).status).toBe('LIVE');
  });

  it('cancel: reason rules per app, Zoom deleted, reminders skipped, audience told; then 409', async () => {
    const w = await world();
    const d = await distributor(w);
    const f = await farmer(w.village.id);
    const dm = await createMeeting(meetingBody('DISTRIBUTOR', { ...slot(), audience: { mode: 'SELECTED', profileIds: [d.id] } }));
    const noReason = await call('post', `/meetings/${dm.id}/cancel`, {});
    expect(fieldErrors(noReason)).toEqual({ 'body.reason': 'Enter the reason for cancelling (3–500 characters).' });
    testZoom.reset();
    const res = await call('post', `/meetings/${dm.id}/cancel`, { reason: 'Speaker unavailable', expectedUpdatedAt: dm.updatedAt });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Speaker unavailable',
      canChange: false,
      cancelledBy: { id: expect.any(String) },
    });
    expect(res.body.data.reminders.every((r: { status: string }) => r.status === 'SKIPPED')).toBe(true);
    expect(testZoom.calls).toEqual([{ op: 'delete', meetingNumber: dm.zoomMeetingId }]);
    const n = await notes(d.userId, 'MEETING_CANCELLED_DISTRIBUTOR');
    expect(n).toHaveLength(1);
    expect(n[0]!.message).toMatch(/has been cancelled\. Reason: Speaker unavailable$/);
    const twice = await call('post', `/meetings/${dm.id}/cancel`, { reason: 'Again' });
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe('This meeting has been cancelled.');
    expect(
      (
        await call('put', `/meetings/${dm.id}`, {
          ...meetingBody('DISTRIBUTOR', { ...slot(), audience: { mode: 'SELECTED', profileIds: [d.id] } }),
          app: undefined,
          type: undefined,
        })
      ).status,
    ).toBe(409);
    expect(await prisma.auditLog.count({ where: { action: 'MEETING_CANCELLED', entityId: dm.id } })).toBe(1);

    // Farmer meetings: the reason is optional.
    const fm = await createMeeting(meetingBody('FARMER', { ...slot(), audience: { mode: 'SELECTED', profileIds: [f.id] } }));
    expect((await call('post', `/meetings/${fm.id}/cancel`, {})).status).toBe(200);
    expect((await notes(f.userId!, 'MEETING_CANCELLED_FARMER'))[0]!.message).toMatch(/has been cancelled\. $/);
  });

  it('Copy Meeting Link: one-to-one only, not cancelled / ended; share text; audited', async () => {
    const w = await world();
    const f = await farmer(w.village.id);
    const group = await createMeeting(meetingBody('FARMER', { ...slot(), audience: { mode: 'SELECTED', profileIds: [f.id] } }));
    const g = await call('get', `/meetings/${group.id}/link`);
    expect(g.status).toBe(409);
    expect(g.body.error.message).toBe('Copy Meeting Link is available for one-to-one meetings only.');
    const at = { date: day(45), startTime: '14:30' };
    const one = await createMeeting(
      meetingBody('FARMER', {
        ...at,
        title: 'Field visit follow-up',
        durationMinutes: 30,
        type: 'ONE_TO_ONE',
        audience: { mode: 'SELECTED', profileIds: [f.id] },
      }),
    );
    const link = await get<{ joinUrl: string; zoomMeetingId: string; passcode: string; shareText: string }>(`/meetings/${one.id}/link`);
    const n = one.zoomMeetingId;
    const [y, mo, dd] = at.date.split('-');
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(mo) - 1];
    expect(link).toEqual({
      joinUrl: one.joinUrl,
      zoomMeetingId: n,
      passcode: one.passcode,
      shareText: `SCT Vedic meeting: Field visit follow-up\n${dd} ${mon} ${y}, 2:30 pm IST (30 min)\nJoin: ${one.joinUrl}\nMeeting ID: ${n.slice(0, 3)} ${n.slice(3, 7)} ${n.slice(7)}\nPasscode: ${one.passcode}`,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'MEETING_LINK_COPIED', entityId: one.id } });
    expect(JSON.stringify(audit)).not.toContain(one.passcode);
    await prisma.meeting.update({
      where: { id: one.id },
      data: { startAt: new Date(Date.now() - 3600_000), endAt: new Date(Date.now() - 60_000) },
    });
    const ended = await call('get', `/meetings/${one.id}/link`);
    expect(ended.status).toBe(409);
    expect(ended.body.error.message).toBe('This meeting has ended.');
    const two = await createMeeting(
      meetingBody('FARMER', { ...slot(), type: 'ONE_TO_ONE', audience: { mode: 'SELECTED', profileIds: [f.id] } }),
    );
    await call('post', `/meetings/${two.id}/cancel`, {});
    expect((await call('get', `/meetings/${two.id}/link`)).body.error.message).toBe('This meeting has been cancelled.');
  });
});

describe('Meetings: participation, lists, scope', () => {
  it('participation (DA28): joined first, filters, search, paging; CSV export with permission', async () => {
    const w = await world();
    const a = await farmer(w.village.id, { firstName: 'Anil' });
    const b = await farmer(w.village.id, { firstName: 'Bharat' });
    const c = await farmer(w.village.id, { firstName: 'Chetan' });
    const m = await createMeeting(meetingBody('FARMER', { ...slot(), audience: { mode: 'SELECTED', profileIds: [a.id, b.id, c.id] } }));
    const t0 = Date.now();
    await prisma.meetingJoinAttempt.createMany({
      data: [
        { meetingId: m.id, farmerId: c.id, userId: c.userId!, joinedAt: new Date(t0 - 300_000) },
        { meetingId: m.id, farmerId: c.id, userId: c.userId!, joinedAt: new Date(t0 - 200_000) },
        { meetingId: m.id, farmerId: b.id, userId: b.userId!, joinedAt: new Date(t0 - 100_000) },
      ],
    });
    const res = await call('get', `/meetings/${m.id}/participation`);
    expect(res.status).toBe(200);
    expect(
      res.body.data.map((r: { profile: { id: string }; status: string; attempts: number }) => [r.profile.id, r.status, r.attempts]),
    ).toEqual([
      [b.id, 'JOINED', 1],
      [c.id, 'JOINED', 2],
      [a.id, 'NOT_JOINED', 0],
    ]);
    expect(res.body.data[1]).toMatchObject({
      firstJoinedAt: new Date(t0 - 300_000).toISOString(),
      lastJoinedAt: new Date(t0 - 200_000).toISOString(),
    });
    expect(res.body.meta.total).toBe(3);
    const notJoined = await get<{ profile: { id: string } }[]>(`/meetings/${m.id}/participation?status=NOT_JOINED`);
    expect(notJoined.map((r) => r.profile.id)).toEqual([a.id]);
    const search = await get<{ profile: { id: string } }[]>(`/meetings/${m.id}/participation?search=${c.code}`);
    expect(search.map((r) => r.profile.id)).toEqual([c.id]);
    const page2 = await call('get', `/meetings/${m.id}/participation?limit=2&page=2`);
    expect(page2.body.data.map((r: { profile: { id: string } }) => r.profile.id)).toEqual([a.id]);
    const detail = await get<MeetingDetail>(`/meetings/${m.id}`);
    expect(detail).toMatchObject({ joinCount: 3, joinedCount: 2 });

    const csv = await call('get', `/meetings/${m.id}/participation/export?format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toBe(
      `attachment; filename="meeting-participation-${String(m.date).replace(/-/g, '')}-${m.id.slice(0, 8)}.csv"`,
    );
    const lines = csv.text.split('\r\n').filter(Boolean);
    expect(lines[0]).toBe('﻿Code,Name,Mobile,Village,Area,Status,First join,Latest join,Join attempts');
    expect(lines).toHaveLength(4);
    expect(lines[2]).toContain(`${c.code},${c.name},`);
    expect(lines[2]).toContain(`,${w.village.name},"${w.taluka.name}, ${w.district.name}, ${w.state.name}",Joined,`);
    expect(lines[2]).toMatch(/,Joined,\d{2}\/\d{2}\/\d{4} \d{2}:\d{2},\d{2}\/\d{2}\/\d{4} \d{2}:\d{2},2$/);
    expect(lines[3]).toMatch(/,Not joined,,,0$/);
    expect((await call('get', `/meetings/${m.id}/participation/export`)).status).toBe(422);
    expect(await prisma.auditLog.count({ where: { action: 'MEETING_PARTICIPATION_EXPORTED', entityId: m.id } })).toBe(1);
    const viewer = await createUser({ 'meetings:view': 'ALL' });
    expect((await call('get', `/meetings/${m.id}/participation/export?format=csv`, undefined, viewer)).status).toBe(403);
    expect((await call('get', `/meetings/${m.id}/participation`, undefined, viewer)).status).toBe(200);
    // Distributors: Role column.
    const d = await distributor(w);
    const dm = await createMeeting(meetingBody('DISTRIBUTOR', { ...slot(), audience: { mode: 'SELECTED', profileIds: [d.id] } }));
    const dcsv = await call('get', `/meetings/${dm.id}/participation/export?format=csv`);
    expect(dcsv.text.split('\r\n')[0]).toBe('﻿Code,Name,Mobile,Role,Area,Status,First join,Latest join,Join attempts');
    expect(dcsv.text.split('\r\n')[1]).toContain(`${d.code},${d.name},`);
    expect(dcsv.text.split('\r\n')[1]).toContain(`,${w.tier!.name},${w.district.name},Not joined,,,0`);
  });

  it('lists with filters (period, status, type, dates, search) and validates the query', async () => {
    const w = await world();
    const f = await farmer(w.village.id, { firstName: `Listed${w.s}` });
    const at = { date: day(120), startTime: '09:00' };
    const one = await createMeeting(
      meetingBody('FARMER', { ...at, title: `Listed one ${w.s}`, type: 'ONE_TO_ONE', audience: { mode: 'SELECTED', profileIds: [f.id] } }),
    );
    const group = await createMeeting(
      meetingBody('FARMER', {
        date: day(121),
        startTime: '09:00',
        title: `Listed group ${w.s}`,
        audience: { mode: 'SELECTED', profileIds: [f.id] },
      }),
    );
    const cancelled = await createMeeting(
      meetingBody('FARMER', {
        date: day(122),
        startTime: '09:00',
        title: `Listed gone ${w.s}`,
        audience: { mode: 'SELECTED', profileIds: [f.id] },
      }),
    );
    await call('post', `/meetings/${cancelled.id}/cancel`, {});
    const ids = async (q: string) =>
      (await get<{ id: string }[]>(`/meetings?app=FARMER&search=${encodeURIComponent(`Listed`)}&limit=100${q}`)).map((m) => m.id);
    const mine = [one.id, group.id, cancelled.id];
    const pick = (xs: string[]) => xs.filter((x) => mine.includes(x));
    expect(pick(await ids(''))).toEqual([cancelled.id, group.id, one.id]);
    expect(pick(await ids('&period=UPCOMING'))).toEqual([one.id, group.id]);
    expect(pick(await ids('&period=PAST'))).toEqual([cancelled.id]);
    expect(pick(await ids('&status=CANCELLED,LIVE'))).toEqual([cancelled.id]);
    expect(pick(await ids('&status=SCHEDULED'))).toEqual([group.id, one.id]);
    expect(pick(await ids('&type=ONE_TO_ONE'))).toEqual([one.id]);
    expect(pick(await ids(`&from=${day(121)}&to=${day(121)}`))).toEqual([group.id]);
    // One-to-one participant name / code.
    const byCode = await get<{ id: string; participant: { id: string } | null }[]>(`/meetings?app=FARMER&search=${f.code}`);
    expect(byCode.map((m) => m.id)).toEqual([one.id]);
    expect(byCode[0]!.participant!.id).toBe(f.id);
    expect((await get<{ id: string }[]>(`/meetings?app=DISTRIBUTOR&search=Listed`)).map((m) => m.id)).not.toContain(one.id);
    const noApp = await call('get', '/meetings');
    expect(noApp.status).toBe(422);
    expect(fieldErrors(noApp)).toMatchObject({ 'query.app': 'Choose the farmer or distributor meetings.' });
    expect((await call('get', `/meetings?app=FARMER&from=${day(5)}&to=${day(4)}`)).status).toBe(422);
    expect((await call('get', '/meetings?app=FARMER&status=OPEN')).status).toBe(422);
    expect((await call('get', '/meetings?app=FARMER&limit=101')).status).toBe(422);
  });

  it('permissions and OWN scope (meetings you created); the farmer record Meetings tab', async () => {
    const w = await world();
    const f = await farmer(w.village.id);
    const ownUser = await createUser({
      'meetings:list': 'OWN',
      'meetings:view': 'OWN',
      'meetings:create': 'ALL',
      'meetings:edit': 'OWN',
      'farmers:view': 'ALL',
    });
    const reader = await createUser({ 'meetings:list': 'ALL' });
    const admins = await createMeeting(
      meetingBody('FARMER', { ...slot(), title: `Admin meeting ${w.s}`, audience: { mode: 'SELECTED', profileIds: [f.id] } }),
    );
    const mine = await createMeeting(
      meetingBody('FARMER', {
        ...slot(),
        title: `Own meeting ${w.s}`,
        type: 'ONE_TO_ONE',
        audience: { mode: 'SELECTED', profileIds: [f.id] },
      }),
      ownUser,
    );
    const listed = await get<{ id: string }[]>(`/meetings?app=FARMER&search=${w.s}`, ownUser);
    expect(listed.map((m) => m.id)).toEqual([mine.id]);
    expect((await call('get', `/meetings/${admins.id}`, undefined, ownUser)).status).toBe(403);
    expect((await call('get', `/meetings/${mine.id}`, undefined, ownUser)).status).toBe(200);
    expect((await call('post', `/meetings/${admins.id}/cancel`, {}, ownUser)).status).toBe(403);
    expect((await call('get', `/meetings/${admins.id}/participation`, undefined, ownUser)).status).toBe(403);
    expect((await call('get', `/meetings/${mine.id}/link`, undefined, ownUser)).status).toBe(200);
    // Without the permission.
    expect((await call('get', '/meetings/config', undefined, reader)).status).toBe(200);
    // The form also opens from the farmer record for a meetings:create-only role; config needs list OR create.
    const creatorOnly = await createUser({ 'meetings:create': 'ALL' });
    expect((await call('get', '/meetings/config', undefined, creatorOnly)).status).toBe(200);
    const outsider = await createUser({ 'farmers:view': 'ALL' });
    expect((await call('get', '/meetings/config', undefined, outsider)).status).toBe(403);
    expect((await call('post', '/meetings', meetingBody('FARMER', { ...slot(), audience: { mode: 'ALL' } }), reader)).status).toBe(403);
    expect((await call('get', '/meetings/candidates?app=FARMER', undefined, reader)).status).toBe(403);
    expect((await call('get', `/meetings/${mine.id}`, undefined, reader)).status).toBe(403);
    expect((await call('get', '/meetings/00000000-0000-4000-8000-000000000000')).status).toBe(404);

    // Farmer record tab: both permissions; OWN on meetings:list keeps only own meetings.
    await prisma.meetingJoinAttempt.create({ data: { meetingId: admins.id, farmerId: f.id, userId: f.userId! } });
    const tab = await call('get', `/farmers/${f.id}/meetings`);
    expect(tab.status).toBe(200);
    expect(tab.body.data.map((m: { id: string }) => m.id)).toEqual(expect.arrayContaining([admins.id, mine.id]));
    const row = tab.body.data.find((m: { id: string }) => m.id === admins.id);
    expect(row.farmerJoins).toEqual({ attempts: 1, firstJoinedAt: expect.any(String), lastJoinedAt: expect.any(String) });
    expect((await get<{ id: string }[]>(`/farmers/${f.id}/meetings?type=ONE_TO_ONE`)).map((m) => m.id)).toEqual([mine.id]);
    expect((await get<{ id: string }[]>(`/farmers/${f.id}/meetings`, ownUser)).map((m) => m.id)).toEqual([mine.id]);
    expect((await call('get', `/farmers/${f.id}/meetings`, undefined, reader)).status).toBe(403);
    expect((await call('get', `/farmers/00000000-0000-4000-8000-000000000000/meetings`)).status).toBe(404);
  });
});

describe('Admin messages: crop filter (step 16)', () => {
  it('farmer campaigns filter by crop; other apps refuse cropIds', async () => {
    const w = await world();
    const grower = await farmer(w.village.id);
    await plant(w, grower);
    const preview = await call('post', '/notifications/preview', {
      app: 'FARMER',
      audience: filtered({ locationIds: [w.village.id], cropIds: [w.crop.id] }),
    });
    expect(preview.status).toBe(200);
    expect(preview.body.data.matched).toBeGreaterThanOrEqual(1);
    const growers = await prisma.farmerProfile.count({
      where: {
        deletedAt: null,
        status: 'ACTIVE',
        villageId: w.village.id,
        plantations: { some: { cropId: w.crop.id, status: 'ACTIVE', deletedAt: null } },
      },
    });
    expect(preview.body.data.matched).toBe(growers);
    const all = await call('post', '/notifications/preview', { app: 'FARMER', audience: filtered({ locationIds: [w.village.id] }) });
    expect(all.body.data.matched).toBeGreaterThan(growers);
    const sent = await call('post', '/notifications', {
      app: 'FARMER',
      audience: filtered({ locationIds: [w.village.id], cropIds: [w.crop.id] }),
      title: 'Crop advisory',
      message: 'Spray neem oil this week.',
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect((await notes(grower.userId!, 'ADMIN_MESSAGE')).map((n) => n.title)).toContain('Crop advisory');
    const dist = await call('post', '/notifications/preview', { app: 'DISTRIBUTOR', audience: filtered({ cropIds: [w.crop.id] }) });
    expect(dist.status).toBe(422);
    expect(fieldErrors(dist)).toEqual({ 'body.audience.cropIds': 'Crops apply to farmers only.' });
    const officer = await call('post', '/notifications', {
      app: 'OFFICER',
      audience: filtered({ cropIds: [w.crop.id] }),
      title: 'Officer note',
      message: 'Please visit the farmers.',
    });
    expect(fieldErrors(officer)).toEqual({ 'body.audience.cropIds': 'Crops apply to farmers only.' });
    // Older clients may omit cropIds.
    expect(
      (
        await call('post', '/notifications/preview', {
          app: 'FARMER',
          audience: { mode: 'FILTERED', locationIds: [w.village.id], tierIds: [] },
        })
      ).status,
    ).toBe(200);
  });
});
