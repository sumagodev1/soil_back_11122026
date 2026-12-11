import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin } from '../helpers/api';

describe('Audit logs API', () => {
  it('lists entries newest first with actor names, filtered by action and entity', async () => {
    const admin = await superAdmin();
    const u = await createUser(null); // writes USER_CREATED with the admin as actor
    const res = await api()
      .get(`${P}/audit-logs`)
      .query({ action: 'USER_CREATED,USER_UPDATED', entityId: u.user.id })
      .set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.meta.total).toBe(1);
    expect(res.body.data[0]).toMatchObject({ action: 'USER_CREATED', entityType: 'user', entityId: u.user.id });
    expect(res.body.data[0].actor).toMatchObject({ id: admin.user.id, name: expect.any(String) });
    expect(JSON.stringify(res.body.data[0].newValues ?? {})).not.toMatch(/password/i);

    const all = await api().get(`${P}/audit-logs`).query({ limit: 5 }).set(bearer(admin.token));
    const times = all.body.data.map((e: { createdAt: string }) => Date.parse(e.createdAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  it('records sign-ins and gives the detail of one entry', async () => {
    const admin = await superAdmin();
    const u = await createUser(null); // createUser signs in
    const list = await api().get(`${P}/audit-logs`).query({ action: 'AUTH_LOGIN', actorId: u.user.id }).set(bearer(admin.token));
    expect(list.body.meta.total).toBe(1);
    const entry = list.body.data[0];
    expect(entry.ipAddress).toEqual(expect.any(String));
    expect(entry.requestId).toEqual(expect.any(String));

    const one = await api().get(`${P}/audit-logs/${entry.id}`).set(bearer(admin.token));
    expect(one.status).toBe(200);
    expect(one.body.data.id).toBe(entry.id);
  });

  it('validates the date range and the action list', async () => {
    const admin = await superAdmin();
    const reversed = await api().get(`${P}/audit-logs`).query({ from: '2026-12-08', to: '2026-01-01' }).set(bearer(admin.token));
    expect(reversed.status).toBe(422);
    const injected = await api().get(`${P}/audit-logs`).query({ action: "USER_CREATED') OR 1=1--" }).set(bearer(admin.token));
    expect(injected.status).toBe(422);
  });

  it('OWN scope shows only your own activity', async () => {
    const u = await createUser({ 'audit_logs:list': 'OWN', 'audit_logs:view': 'OWN' });
    const res = await api().get(`${P}/audit-logs`).query({ limit: 100 }).set(bearer(u.token));
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(0); // at least their own sign-in
    expect(res.body.data.every((e: { actorId: string }) => e.actorId === u.user.id)).toBe(true);

    const someoneElses = await prisma.auditLog.findFirstOrThrow({ where: { actorId: { not: u.user.id } } });
    expect((await api().get(`${P}/audit-logs/${someoneElses.id}`).set(bearer(u.token))).status).toBe(403);

    const attempts = await api().get(`${P}/audit-logs/login-attempts`).set(bearer(u.token));
    expect(attempts.body.data.every((a: { user: { id: string } | null }) => a.user?.id === u.user.id)).toBe(true);
  });

  it('GET /audit-logs/meta lists distinct actions and entity types', async () => {
    const res = await api().get(`${P}/audit-logs/meta`).set(bearer((await superAdmin()).token));
    expect(res.body.data.actions).toEqual(expect.arrayContaining(['AUTH_LOGIN', 'USER_CREATED']));
    expect(res.body.data.entityTypes).toContain('user');
  });

  it('login-attempts can be filtered by outcome', async () => {
    const u = await createUser(null);
    await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: 'Wrong#Pass1' });
    const admin = await superAdmin();
    const failed = await api().get(`${P}/audit-logs/login-attempts`).query({ userId: u.user.id, success: 'false' }).set(bearer(admin.token));
    expect(failed.body.meta.total).toBe(1);
    expect(failed.body.data[0]).toMatchObject({ success: false, failureReason: 'INVALID_PASSWORD' });
  });

  it('exports CSV (needs audit_logs:export), streams a header row, and audits the export', async () => {
    const lister = await createUser({ 'audit_logs:list': 'ALL' });
    expect((await api().get(`${P}/audit-logs/export`).set(bearer(lister.token))).status).toBe(403);

    const admin = await superAdmin();
    const res = await api().get(`${P}/audit-logs/export`).query({ action: 'AUTH_LOGIN' }).set(bearer(admin.token)).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="audit-logs-.*\.csv"/);
    expect(res.headers['cache-control']).toBe('no-store');
    const lines = res.text.replace(/^﻿/, '').trim().split('\r\n');
    expect(lines[0]).toBe('Timestamp,Action,Entity Type,Entity ID,Actor,Actor Email,IP Address,User Agent,Old Values,New Values,Request ID');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.slice(1).every((l) => l.split(',')[1] === 'AUTH_LOGIN')).toBe(true);

    await expect.poll(() => prisma.auditLog.count({ where: { action: 'AUDIT_LOGS_EXPORTED', actorId: admin.user.id } })).toBeGreaterThan(0);
  });
});

describe('Dashboard API', () => {
  it('GET /dashboard/stats returns the counters', async () => {
    const res = await api().get(`${P}/dashboard/stats`).query({ tz: 'Asia/Kolkata' }).set(bearer((await superAdmin()).token));
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.timeZone).toBe('Asia/Kolkata');
    expect(d.users.total).toBe(await prisma.user.count({ where: { deletedAt: null } }));
    expect(d.users.active + d.users.inactive).toBe(d.users.total);
    expect(d.permissions.total).toBe(await prisma.permission.count({ where: { deletedAt: null } }));
    expect(d.logins.today.successful).toBeGreaterThan(0);
  });

  it('GET /dashboard/login-activity returns one bucket per day, oldest first, today included', async () => {
    const res = await api().get(`${P}/dashboard/login-activity`).query({ days: 7, tz: 'UTC' }).set(bearer((await superAdmin()).token));
    expect(res.status).toBe(200);
    const days = res.body.data as { date: string; successful: number; failed: number }[];
    expect(days).toHaveLength(7);
    expect(days.at(-1)!.date).toBe(new Date().toISOString().slice(0, 10));
    expect(days.map((d) => d.date)).toEqual([...days.map((d) => d.date)].sort());
    expect(days.at(-1)!.successful).toBeGreaterThan(0);
  });

  it('rejects an unknown time zone and out-of-range days (422)', async () => {
    const admin = await superAdmin();
    expect((await api().get(`${P}/dashboard/stats`).query({ tz: 'Mars/Olympus' }).set(bearer(admin.token))).status).toBe(422);
    expect((await api().get(`${P}/dashboard/login-activity`).query({ days: 365 }).set(bearer(admin.token))).status).toBe(422);
  });

  it('recent activity needs dashboard:view and audit_logs:list', async () => {
    const viewer = await createUser({ 'dashboard:view': 'ALL' });
    expect((await api().get(`${P}/dashboard/stats`).set(bearer(viewer.token))).status).toBe(200);
    expect((await api().get(`${P}/dashboard/recent-activity`).set(bearer(viewer.token))).status).toBe(403);

    const both = await createUser({ 'dashboard:view': 'ALL', 'audit_logs:list': 'OWN' });
    const res = await api().get(`${P}/dashboard/recent-activity`).set(bearer(both.token));
    expect(res.status).toBe(200);
    expect(res.body.data.every((e: { actorId?: string; actor?: { id: string } }) => (e.actorId ?? e.actor?.id) === both.user.id)).toBe(true);
  });
});
