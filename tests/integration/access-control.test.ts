import { describe, expect, it } from 'vitest';
import {
  api,
  bearer,
  createRole,
  createUser,
  login,
  P,
  permissionIds,
  prisma,
  refreshCookieOf,
  seededRoleId,
  superAdmin,
} from '../helpers/api';

describe('authorize(): permission per route', () => {
  it('returns 403 FORBIDDEN without the permission, 200 with it', async () => {
    const none = await createUser(null);
    const viewer = await createUser({ 'users:list': 'ALL' });

    const denied = await api().get(`${P}/users`).set(bearer(none.token));
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ success: false, error: { code: 'FORBIDDEN' } });

    expect((await api().get(`${P}/users`).set(bearer(viewer.token))).status).toBe(200);
    // users:list does not imply users:create.
    expect((await api().post(`${P}/users`).set(bearer(viewer.token)).send({})).status).toBe(403);
  });

  it('checks the permission before validating the body (no information leak)', async () => {
    const none = await createUser(null);
    const res = await api().post(`${P}/roles`).set(bearer(none.token)).send({ nonsense: true });
    expect(res.status).toBe(403);
  });

  it('a Super Admin passes every route', async () => {
    const admin = await superAdmin();
    for (const path of ['/users', '/roles', '/permissions', '/modules', '/menus/tree', '/audit-logs', '/dashboard/stats']) {
      expect((await api().get(`${P}${path}`).set(bearer(admin.token))).status, path).toBe(200);
    }
  });

  it('an inactive permission grants nothing', async () => {
    const u = await createUser({ 'roles:list': 'ALL' });
    expect((await api().get(`${P}/roles`).set(bearer(u.token))).status).toBe(200);
    // Deactivate a non-system permission: create one, grant it, deactivate it.
    const admin = await superAdmin();
    const mod = await prisma.module.findUniqueOrThrow({ where: { code: 'users' } });
    const approve = await prisma.action.findUniqueOrThrow({ where: { code: 'approve' } });
    const created = await api().post(`${P}/permissions`).set(bearer(admin.token)).send({ moduleId: mod.id, actionId: approve.id });
    expect(created.status).toBe(201);
    const holder = await createUser({ 'users:approve': 'ALL' });
    const before = await api().get(`${P}/me/permissions`).set(bearer(holder.token));
    expect(before.body.data.permissions).toContainEqual({ key: 'users:approve', scope: 'ALL' });

    // Creating a permission made the Super Admin's token stale: superAdmin() refreshes it.
    await api().patch(`${P}/permissions/${created.body.data.id}/status`).set(bearer((await superAdmin()).token)).send({ isActive: false }).expect(200);
    const refreshed = await api().post(`${P}/auth/refresh`).set('Cookie', holder.cookie);
    const after = await api().get(`${P}/me/permissions`).set(bearer(refreshed.body.data.accessToken));
    expect(after.body.data.permissions).not.toContainEqual(expect.objectContaining({ key: 'users:approve' }));
  });
});

describe('TOKEN_STALE: permission changes apply on the next request', () => {
  it('changing a role makes its holders refresh, then the new permissions apply', async () => {
    const admin = await superAdmin();
    const u = await createUser({ 'users:list': 'ALL' });
    expect((await api().get(`${P}/roles`).set(bearer(u.token))).status).toBe(403);

    const ids = await permissionIds(['users:list', 'roles:list']);
    await api()
      .put(`${P}/roles/${u.roleId}/permissions`)
      .set(bearer(admin.token))
      .send({ permissions: [{ permissionId: ids.get('users:list'), scope: 'ALL' }, { permissionId: ids.get('roles:list'), scope: 'ALL' }] })
      .expect(200);

    const stale = await api().get(`${P}/roles`).set(bearer(u.token));
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('TOKEN_STALE');

    const refreshed = await api().post(`${P}/auth/refresh`).set('Cookie', u.cookie);
    expect(refreshed.status).toBe(200);
    expect((await api().get(`${P}/roles`).set(bearer(refreshed.body.data.accessToken))).status).toBe(200);
  });

  it('removing a role from a user takes effect immediately', async () => {
    const admin = await superAdmin();
    const u = await createUser({ 'users:list': 'ALL' });
    await api().put(`${P}/users/${u.user.id}/roles`).set(bearer(admin.token)).send({ roleIds: [] }).expect(200);
    expect((await api().get(`${P}/users`).set(bearer(u.token))).body.error.code).toBe('TOKEN_STALE');
    const refreshed = await api().post(`${P}/auth/refresh`).set('Cookie', u.cookie);
    expect((await api().get(`${P}/users`).set(bearer(refreshed.body.data.accessToken))).status).toBe(403);
  });
});

describe('OWN scope: only records you created', () => {
  it('lists, views and edits only own users', async () => {
    const manager = await createUser({ 'users:list': 'OWN', 'users:view': 'OWN', 'users:edit': 'OWN', 'users:create': 'ALL' });
    const mine = await createUser(null, { creator: manager });
    const notMine = await createUser(null); // created by the Super Admin

    const list = await api().get(`${P}/users?limit=100`).set(bearer(manager.token));
    expect(list.status).toBe(200);
    const ids = list.body.data.map((u: { id: string }) => u.id);
    expect(ids).toEqual([mine.user.id]);
    expect(list.body.meta.total).toBe(1);

    expect((await api().get(`${P}/users/${mine.user.id}`).set(bearer(manager.token))).status).toBe(200);
    const foreign = await api().get(`${P}/users/${notMine.user.id}`).set(bearer(manager.token));
    expect(foreign.status).toBe(403);
    expect(foreign.body.error.message).toMatch(/only covers records you own/);

    expect((await api().put(`${P}/users/${mine.user.id}`).set(bearer(manager.token)).send({ firstName: 'Renamed' })).status).toBe(200);
    expect((await api().put(`${P}/users/${notMine.user.id}`).set(bearer(manager.token)).send({ firstName: 'X' })).status).toBe(403);
  });

  it('the widest scope wins when two roles grant the same permission', async () => {
    const own = await createRole({ 'users:list': 'OWN' });
    const all = await createRole({ 'users:list': 'ALL' });
    const u = await createUser(null, { roleIds: [own.id, all.id] });
    const perms = await api().get(`${P}/me/permissions`).set(bearer(u.token));
    expect(perms.body.data.permissions).toContainEqual({ key: 'users:list', scope: 'ALL' });
  });
});

describe('privilege escalation is refused by the API', () => {
  it('you cannot grant a permission you do not hold, or a wider scope', async () => {
    const roleAdmin = await createUser({ 'roles:create': 'ALL', 'roles:edit': 'ALL', 'roles:view': 'ALL', 'users:list': 'OWN' });
    const ids = await permissionIds(['users:list', 'users:delete']);

    const tooMuch = await api()
      .post(`${P}/roles`)
      .set(bearer(roleAdmin.token))
      .send({ name: 'Sneaky', code: `SNEAKY_${Date.now()}`, permissions: [{ permissionId: ids.get('users:delete'), scope: 'ALL' }] });
    expect(tooMuch.status).toBe(403);
    expect(tooMuch.body.error.message).toMatch(/do not hold: users:delete/);

    const wider = await api()
      .post(`${P}/roles`)
      .set(bearer(roleAdmin.token))
      .send({ name: 'Wider', code: `WIDER_${Date.now()}`, permissions: [{ permissionId: ids.get('users:list'), scope: 'ALL' }] });
    expect(wider.status).toBe(403);
    expect(wider.body.error.message).toMatch(/users:list \(ALL\)/);

    const ok = await api()
      .post(`${P}/roles`)
      .set(bearer(roleAdmin.token))
      .send({ name: 'Fine', code: `FINE_${Date.now()}`, permissions: [{ permissionId: ids.get('users:list'), scope: 'OWN' }] });
    expect(ok.status).toBe(201);
  });

  it('you cannot assign the Super Admin role or a more powerful role', async () => {
    const userAdmin = await createUser({ 'users:create': 'ALL', 'users:edit': 'ALL', 'users:list': 'ALL', 'users:view': 'ALL' });
    const target = await createUser(null);
    const superRole = await seededRoleId('SUPER_ADMIN');
    const adminRole = await seededRoleId('ADMIN');

    const sa = await api().put(`${P}/users/${target.user.id}/roles`).set(bearer(userAdmin.token)).send({ roleIds: [superRole] });
    expect(sa.status).toBe(403);
    expect(sa.body.error.message).toMatch(/Only a Super Admin can assign the Super Admin role/);

    const strong = await api().put(`${P}/users/${target.user.id}/roles`).set(bearer(userAdmin.token)).send({ roleIds: [adminRole] });
    expect(strong.status).toBe(403);
    expect(strong.body.error.message).toMatch(/has permissions you do not hold/);
  });

  it('you cannot manage a Super Admin or a more powerful account', async () => {
    const admin = await superAdmin();
    const userAdmin = await createUser({ 'users:edit': 'ALL', 'users:list': 'ALL', 'users:view': 'ALL', 'users:delete': 'ALL' });
    const stronger = await createUser({ 'users:edit': 'ALL', 'roles:delete': 'ALL' });

    const onSa = await api().patch(`${P}/users/${admin.user.id}/status`).set(bearer(userAdmin.token)).send({ isActive: false });
    expect(onSa.status).toBe(403);
    expect(onSa.body.error.message).toMatch(/Only a Super Admin can manage a Super Admin account/);

    const reset = await api()
      .post(`${P}/users/${stronger.user.id}/reset-password`)
      .set(bearer(userAdmin.token))
      .send({ newPassword: 'Hijack#2026', confirmPassword: 'Hijack#2026' });
    expect(reset.status).toBe(403);
    expect(reset.body.error.message).toMatch(/permissions you do not hold/);
  });

  it('you cannot change your own status or roles, or delete yourself', async () => {
    const admin = await superAdmin();
    const self = admin.user.id;
    expect((await api().patch(`${P}/users/${self}/status`).set(bearer(admin.token)).send({ isActive: false })).body.error.message).toMatch(
      /own status/,
    );
    expect((await api().put(`${P}/users/${self}/roles`).set(bearer(admin.token)).send({ roleIds: [] })).body.error.message).toMatch(/own roles/);
    expect((await api().delete(`${P}/users/${self}`).set(bearer(admin.token))).body.error.message).toMatch(/delete your own account/);
  });

  it('only a Super Admin can modify a system role', async () => {
    const roleAdmin = await createUser({ 'roles:edit': 'ALL', 'roles:view': 'ALL', 'roles:delete': 'ALL' });
    const viewerRole = await seededRoleId('VIEWER');
    const adminRole = await seededRoleId('ADMIN');
    // VIEWER is not a system role, but it holds permissions this user lacks.
    expect((await api().put(`${P}/roles/${viewerRole}`).set(bearer(roleAdmin.token)).send({ name: 'Hacked' })).status).toBe(403);
    const sys = await api().put(`${P}/roles/${adminRole}`).set(bearer(roleAdmin.token)).send({ name: 'Hacked' });
    expect(sys.status).toBe(403);
    expect(sys.body.error.message).toMatch(/system role/);
  });
});

describe('GET /me/access: what the frontend builds the UI from', () => {
  it('returns roles, permissions, a module map and only the menus the user may see', async () => {
    const u = await createUser({ 'users:list': 'ALL', 'users:view': 'OWN' });
    const res = await api().get(`${P}/me/access`).set(bearer(u.token));
    expect(res.status).toBe(200);
    expect(res.body.data.isSuperAdmin).toBe(false);
    expect(res.body.data.permissions).toEqual([
      { key: 'users:list', scope: 'ALL' },
      { key: 'users:view', scope: 'OWN' },
    ]);
    expect(res.body.data.modules).toEqual({ users: { list: 'ALL', view: 'OWN' } });

    const titles = (nodes: { title: string; children: unknown[] }[]): string[] =>
      nodes.flatMap((n) => [n.title, ...titles(n.children as never)]);
    // Users needs users:list; its group "Access Control" survives because a child is visible.
    expect(titles(res.body.data.menus)).toEqual(['Access Control', 'Users']);
  });

  it('a Super Admin sees every active menu', async () => {
    const admin = await superAdmin();
    const res = await api().get(`${P}/me/menus`).set(bearer(admin.token));
    const count = (nodes: { children: unknown[] }[]): number => nodes.reduce((s, n) => s + 1 + count(n.children as never), 0);
    expect(count(res.body.data)).toBe(await prisma.menu.count({ where: { deletedAt: null, isActive: true } }));
  });

  it('a fresh session reflects new roles (login after assignment)', async () => {
    const admin = await superAdmin();
    const u = await createUser(null);
    await api().put(`${P}/users/${u.user.id}/roles`).set(bearer(admin.token)).send({ roleIds: [await seededRoleId('VIEWER')] }).expect(200);
    const again = await login(u.user.email, u.password);
    const res = await api().get(`${P}/me/permissions`).set(bearer(again.token));
    expect(res.body.data.roles.map((r: { code: string }) => r.code)).toEqual(['VIEWER']);
    expect(res.body.data.permissions.every((p: { key: string }) => /:(view|list)$/.test(p.key))).toBe(true);
    // The old cookie still refreshes (same user, other session) and gets the new permissions.
    const r = await api().post(`${P}/auth/refresh`).set('Cookie', u.cookie);
    expect(refreshCookieOf(r)).toBeTruthy();
  });
});
