import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendMeetingReminders } from '../../src/modules/meetings/meetings.jobs';
import { appSettings, planReminders } from '../../src/modules/meetings/meetings.shared';
import { runJobsTick } from '../../src/modules/notifications/notifications.jobs';
import { prisma } from '../helpers/api';
import { call, createMeeting, day, farmer, makeWorld, meetingBody, notes, setting, type World } from '../helpers/meetings';

/**
 * Step 16: meeting reminders — planReminders (day-of and before-start rules, same-day and within-interval cases)
 * and the reminder job (sent, skipped when cancelled / started / stale).
 */
let worldPromise: Promise<World> | undefined;
const world = () => (worldPromise ??= makeWorld());

beforeAll(async () => {
  await setting('zoom.allowOverlap', true);
});
afterAll(async () => {
  await setting('zoom.allowOverlap', false);
});

const ist = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`);
const reminders = async (meetingId: string) =>
  Object.fromEntries(
    (await prisma.meetingReminder.findMany({ where: { meetingId } })).map((r) => [
      r.kind,
      { status: r.status, sendAt: r.sendAt.toISOString() },
    ]),
  );

describe('planReminders', () => {
  it('day-of at the Settings time, before-start reminder; same-day, early-start and late-creation cases', async () => {
    const w = await world();
    const f = await farmer(w.village.id);
    const m = await createMeeting(
      meetingBody('FARMER', { date: day(60), startTime: '11:00', audience: { mode: 'SELECTED', profileIds: [f.id] } }),
    );
    const farmerS = await appSettings('FARMER');
    const D = '2027-03-10';
    const plan = async (start: string, now: Date, app: 'FARMER' | 'DISTRIBUTOR' = 'FARMER') =>
      planReminders(
        prisma,
        { id: m.id, app, startAt: ist(D, start) },
        app === 'FARMER' ? farmerS : await appSettings('DISTRIBUTOR'),
        now,
      ).then(() => reminders(m.id));

    // Scheduled the day before: both pending (08:00 and start − 60 min).
    expect(await plan('11:00', ist('2027-03-09', '18:00'))).toEqual({
      DAY_OF: { status: 'PENDING', sendAt: ist(D, '08:00').toISOString() },
      BEFORE_START: { status: 'PENDING', sendAt: ist(D, '10:00').toISOString() },
    });
    // Same day: the scheduled notice is the day-of reminder.
    expect(await plan('11:00', ist(D, '07:00'))).toMatchObject({ DAY_OF: { status: 'SKIPPED' }, BEFORE_START: { status: 'PENDING' } });
    // Starts within the before-start interval after the day-of time (08:30 − 60 = 07:30 < 08:00): before-start only.
    expect(await plan('08:30', ist('2027-03-09', '18:00'))).toEqual({
      DAY_OF: { status: 'SKIPPED', sendAt: ist(D, '08:00').toISOString() },
      BEFORE_START: { status: 'PENDING', sendAt: ist(D, '07:30').toISOString() },
    });
    // Starts before the day-of time.
    expect(await plan('06:00', ist('2027-03-09', '18:00'))).toMatchObject({
      DAY_OF: { status: 'SKIPPED' },
      BEFORE_START: { status: 'PENDING' },
    });
    // Created less than the interval before the start: no before-start reminder.
    expect(await plan('11:00', ist(D, '10:30'))).toMatchObject({ DAY_OF: { status: 'SKIPPED' }, BEFORE_START: { status: 'SKIPPED' } });
    // Distributors: 08:00 and start − 15 minutes by default.
    expect(await plan('08:30', ist('2027-03-09', '18:00'), 'DISTRIBUTOR')).toEqual({
      DAY_OF: { status: 'PENDING', sendAt: ist(D, '08:00').toISOString() },
      BEFORE_START: { status: 'PENDING', sendAt: ist(D, '08:15').toISOString() },
    });
    // Same rule as farmers: 08:10 − 15 = 07:55 comes before the day-of time, so only the before-start reminder.
    expect(await plan('08:10', ist('2027-03-09', '18:00'), 'DISTRIBUTOR')).toEqual({
      DAY_OF: { status: 'SKIPPED', sendAt: ist(D, '08:00').toISOString() },
      BEFORE_START: { status: 'PENDING', sendAt: ist(D, '07:55').toISOString() },
    });
    // Settings change the times.
    await setting('meetingsFarmer.dayOfReminderTime', '07:00');
    await setting('meetingsFarmer.beforeStartReminderMinutes', 30);
    try {
      const s = await appSettings('FARMER');
      await planReminders(prisma, { id: m.id, app: 'FARMER', startAt: ist(D, '11:00') }, s, ist('2027-03-09', '18:00'));
      expect(await reminders(m.id)).toEqual({
        DAY_OF: { status: 'PENDING', sendAt: ist(D, '07:00').toISOString() },
        BEFORE_START: { status: 'PENDING', sendAt: ist(D, '10:30').toISOString() },
      });
    } finally {
      await setting('meetingsFarmer.dayOfReminderTime', '08:00');
      await setting('meetingsFarmer.beforeStartReminderMinutes', 60);
    }
    // A meeting scheduled through the API for later today: no day-of reminder.
    const startIst = new Date(Date.now() + 330 * 60_000 + 3 * 3600_000).toISOString();
    if (startIst.slice(0, 10) === day(0)) {
      const today = await createMeeting(
        meetingBody('FARMER', { date: day(0), startTime: startIst.slice(11, 16), audience: { mode: 'SELECTED', profileIds: [f.id] } }),
      );
      expect(today.reminders.find((r) => r.kind === 'DAY_OF')!.status).toBe('SKIPPED');
      expect(today.reminders.find((r) => r.kind === 'BEFORE_START')!.status).toBe('PENDING');
      expect(today.isToday).toBe(true);
    }
  });
});

describe('Reminder job', () => {
  it('sends due reminders to the audience; skips cancelled, started and stale ones; runs from the jobs tick', async () => {
    const w = await world();
    const f = await farmer(w.village.id);
    const noLogin = await farmer(w.village.id, { login: false });
    const sel = { mode: 'SELECTED', profileIds: [f.id, noLogin.id] };
    const date = day(70);
    const m = await createMeeting(meetingBody('FARMER', { date, startTime: '11:00', title: 'Reminder meeting', audience: sel }));
    expect(m.reminders.map((r) => r.status)).toEqual(['PENDING', 'PENDING']);

    // Day-of at 08:00 IST.
    const r1 = await sendMeetingReminders(ist(date, '08:01'));
    expect(r1.sent).toBeGreaterThanOrEqual(1);
    const today = await notes(f.userId!, 'MEETING_TODAY_FARMER');
    expect(today).toHaveLength(1);
    expect(today[0]).toMatchObject({
      title: "Today's Meeting",
      message: "Today's Meeting: Reminder meeting at 11:00 am",
      deepLink: { screen: 'MEETING_DETAILS', params: { meetingId: m.id } },
    });
    expect(await reminders(m.id)).toMatchObject({ DAY_OF: { status: 'SENT' }, BEFORE_START: { status: 'PENDING' } });
    // Sent once only.
    await sendMeetingReminders(ist(date, '08:05'));
    expect(await notes(f.userId!, 'MEETING_TODAY_FARMER')).toHaveLength(1);
    // Before-start at 10:00 IST, through the jobs tick.
    await runJobsTick(ist(date, '10:00'));
    const soon = await notes(f.userId!, 'MEETING_STARTS_SOON_FARMER');
    expect(soon.map((n) => n.message)).toEqual(['Your meeting Reminder meeting starts in 1 hour']);
    const row = await prisma.meetingReminder.findFirstOrThrow({ where: { meetingId: m.id, kind: 'BEFORE_START' } });
    expect(row).toMatchObject({ status: 'SENT', sentAt: ist(date, '10:00') });

    // Cancelled: skipped.
    const c = await createMeeting(meetingBody('FARMER', { date: day(71), startTime: '11:00', audience: sel }));
    await call('post', `/meetings/${c.id}/cancel`, {});
    expect(await reminders(c.id)).toMatchObject({ DAY_OF: { status: 'SKIPPED' }, BEFORE_START: { status: 'SKIPPED' } });
    await prisma.meetingReminder.updateMany({ where: { meetingId: c.id }, data: { status: 'PENDING' } });
    await sendMeetingReminders(ist(day(71), '08:01'));
    expect(await reminders(c.id)).toMatchObject({ DAY_OF: { status: 'SKIPPED' } });
    // Started (the job ran late): skipped.
    const s = await createMeeting(meetingBody('FARMER', { date: day(72), startTime: '11:00', audience: sel }));
    await sendMeetingReminders(ist(day(72), '11:05'));
    expect(await reminders(s.id)).toMatchObject({ DAY_OF: { status: 'SKIPPED' }, BEFORE_START: { status: 'SKIPPED' } });
    // Stale (more than 6 hours late) even though the meeting has not started.
    const late = await createMeeting(meetingBody('FARMER', { date: day(73), startTime: '18:00', audience: sel }));
    await sendMeetingReminders(ist(day(73), '14:30'));
    expect(await reminders(late.id)).toMatchObject({ DAY_OF: { status: 'SKIPPED' }, BEFORE_START: { status: 'PENDING' } });
    expect(await notes(f.userId!, 'MEETING_TODAY_FARMER')).toHaveLength(1);
  });
});
