import { describe, expect, it } from 'vitest';
import { api, bearer, createRole, createUser, P, permissionIds, prisma, seededRoleId, superAdmin, uid } from '../helpers/api';

type Node = { title: string; children: Node[] };
const titles = (nodes: Node[]): string[] => nodes.flatMap((n) => [n.title, ...titles(n.children)]);
const menuId = async (title: string) => (await prisma.menu.findFirstOrThrow({ where: { title, deletedAt: null }, select: { id: true } })).id;
const sidebarOf = async (token: string) => titles((await api().get(`${P}/me/access`).set(bearer(token))).body.data.menus);

interface Item {
  id: string;
  title: string;
  assigned: boolean;
  roleHasPermission: boolean;
  visible: boolean;
  isGroup: boolean;
  module: { code: string } | null;
  children: Item[];
}
const flat = (items: Item[]): Item[] => items.flatMap((i) => [i, ...flat(i.children)]);

describe('Role sidebar (role ↔ menu assignment)', () => {
  it('a new role starts with the items its permissions open', async () => {
    const u = await createUser({ 'users:list': 'ALL', 'dashboard:view': 'ALL' });
    expect(await sidebarOf(u.token)).toEqual(expect.arrayContaining(['Dashboard', 'Access Control', 'Users']));
    expect(await sidebarOf(u.token)).not.toContain('Roles');
  });

  it('the New role wizard: a blank template, then create with chosen permissions and menus', async () => {
    const admin = await superAdmin();
    const tpl = await api().get(`${P}/roles/menu-template`).set(bearer(admin.token));
    expect(tpl.status).toBe(200);
    const flat = (n: { id: string; title: string; assigned: boolean; children: unknown[] }[]): { id: string; title: string; assigned: boolean }[] =>
      n.flatMap((x) => [x, ...flat(x.children as never)]);
    const items = flat(tpl.body.data.items);
    expect(items.some((i) => i.assigned)).toBe(false);
    const users = items.find((i) => i.title === 'Users')!;

    const ids = await permissionIds(['users:list', 'users:view', 'roles:list']);
    const res = await api()
      .post(`${P}/roles`)
      .set(bearer(admin.token))
      .send({
        name: `Wizard ${uid()}`,
        code: `WIZ_${uid()}`,
        permissions: [...ids.values()].map((permissionId) => ({ permissionId, scope: 'ALL' })),
        menuIds: [users.id], // Roles is permitted but deliberately left out of the sidebar
      });
    expect(res.status).toBe(201);
    const menus = await prisma.roleMenu.findMany({ where: { roleId: res.body.data.id }, select: { menuId: true } });
    expect(menus.map((m) => m.menuId)).toEqual([users.id]);

    const bad = await api()
      .post(`${P}/roles`)
      .set(bearer((await superAdmin()).token))
      .send({ name: `Bad ${uid()}`, code: `BAD_${uid()}`, menuIds: ['00000000-0000-4000-8000-0000000000ff'] });
    expect(bad.status).toBe(404);
  });

  it('GET /roles/:id/menus shows every item with assigned / permitted / visible', async () => {
    const admin = await superAdmin();
    const role = await createRole({ 'users:list': 'ALL' });
    const res = await api().get(`${P}/roles/${role.id}/menus`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    const items = flat(res.body.data.items);
    const users = items.find((i) => i.title === 'Users')!;
    const roles = items.find((i) => i.title === 'Roles')!;
    const group = items.find((i) => i.title === 'Access Control')!;
    expect(users).toMatchObject({ assigned: true, roleHasPermission: true, visible: true });
    expect(roles).toMatchObject({ assigned: false, roleHasPermission: false, visible: false });
    expect(group).toMatchObject({ isGroup: true, visible: true });
    // Each item carries its module, so the admin panel can offer its permissions next to it.
    expect(users.module).toMatchObject({ code: 'users' });
    expect(group.module).toMatchObject({ code: 'access_control' });
  });

  it('unticking an item hides it from the sidebar but keeps the permission', async () => {
    const u = await createUser({ 'users:list': 'ALL', 'dashboard:view': 'ALL' });
    const admin = await superAdmin();
    const res = await api()
      .put(`${P}/roles/${u.roleId}/menus`)
      .set(bearer(admin.token))
      .send({ menuIds: [await menuId('Dashboard')] });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ removed: expect.any(Number) });

    const seen = await sidebarOf(u.token);
    expect(seen).toContain('Dashboard');
    expect(seen).not.toContain('Users');
    expect(seen).not.toContain('Access Control'); // the group has no visible child left
    expect((await api().get(`${P}/users`).set(bearer(u.token))).status).toBe(200); // the API still allows it

    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'ROLE_MENUS_UPDATED', entityId: u.roleId! } });
    expect(log.oldValues).toMatchObject({ removed: expect.arrayContaining(['Users']) });
  });

  it('a ticked item stays hidden while the role lacks its permission', async () => {
    const u = await createUser({ 'dashboard:view': 'ALL' });
    const admin = await superAdmin();
    await api()
      .put(`${P}/roles/${u.roleId}/menus`)
      .set(bearer(admin.token))
      .send({ menuIds: [await menuId('Dashboard'), await menuId('Roles')] })
      .expect(200);
    expect(await sidebarOf(u.token)).not.toContain('Roles');
    const items = flat((await api().get(`${P}/roles/${u.roleId}/menus`).set(bearer(admin.token))).body.data.items);
    expect(items.find((i) => i.title === 'Roles')).toMatchObject({ assigned: true, roleHasPermission: false, visible: false });
  });

  it('the union of a user\'s roles decides', async () => {
    const a = await createRole({ 'users:list': 'ALL' });
    const b = await createRole({ 'users:list': 'ALL' });
    const admin = await superAdmin();
    await api().put(`${P}/roles/${a.id}/menus`).set(bearer(admin.token)).send({ menuIds: [] }).expect(200);
    const u = await createUser(null, { roleIds: [a.id, b.id] });
    expect(await sidebarOf(u.token)).toContain('Users'); // role b still shows it
  });

  it('refuses Super Admin (400), unknown items (404) and system roles for non-Super-Admins (403)', async () => {
    const admin = await superAdmin();
    const sa = await api().put(`${P}/roles/${await seededRoleId('SUPER_ADMIN')}/menus`).set(bearer(admin.token)).send({ menuIds: [] });
    expect(sa.status).toBe(400);
    const role = await createRole({});
    const unknown = await api()
      .put(`${P}/roles/${role.id}/menus`)
      .set(bearer(admin.token))
      .send({ menuIds: ['00000000-0000-4000-8000-000000000000'] });
    expect(unknown.status).toBe(404);

    const editor = await createUser({ 'roles:edit': 'ALL', 'roles:view': 'ALL' });
    const sys = await api().put(`${P}/roles/${await seededRoleId('VIEWER')}/menus`).set(bearer(editor.token)).send({ menuIds: [] });
    expect(sys.status).toBe(403);
    expect((await api().put(`${P}/roles/${role.id}/menus`).set(bearer(editor.token)).send({ menuIds: [] })).status).toBe(200);
  });

  it('Super Admin sees every active item regardless of assignments', async () => {
    const admin = await superAdmin();
    const res = await api().get(`${P}/roles/${await seededRoleId('SUPER_ADMIN')}/menus`).set(bearer(admin.token));
    expect(res.body.data.isSuperAdmin).toBe(true);
    expect(flat(res.body.data.items).every((i) => i.assigned)).toBe(true);
  });
});

describe('Menus API: visible to roles', () => {
  it('a new item goes to the roles holding its permission, or to the roles given', async () => {
    const ids = await permissionIds(['roles:list']);
    const holder = await createRole({ 'roles:list': 'ALL' });
    const other = await createRole({ 'users:list': 'ALL' });
    const admin = await superAdmin();

    const byDefault = await api()
      .post(`${P}/menus`)
      .set(bearer(admin.token))
      .send({ title: `Default ${uid()}`, route: '/x', permissionIds: [ids.get('roles:list')] });
    expect(byDefault.status).toBe(201);
    const defaultRoles = byDefault.body.data.roles.map((r: { id: string }) => r.id);
    expect(defaultRoles).toContain(holder.id);
    expect(defaultRoles).not.toContain(other.id);

    const explicit = await api()
      .post(`${P}/menus`)
      .set(bearer(admin.token))
      .send({ title: `Explicit ${uid()}`, route: '/y', roleIds: [other.id] });
    expect(explicit.body.data.roles.map((r: { id: string }) => r.id)).toEqual([other.id]);

    const changed = await api().put(`${P}/menus/${explicit.body.data.id}`).set(bearer(admin.token)).send({ roleIds: [holder.id] });
    expect(changed.body.data.roles.map((r: { id: string }) => r.id)).toEqual([holder.id]);

    const sa = await api()
      .put(`${P}/menus/${explicit.body.data.id}`)
      .set(bearer(admin.token))
      .send({ roleIds: [await seededRoleId('SUPER_ADMIN')] });
    expect(sa.status).toBe(400);

    for (const id of [byDefault.body.data.id, explicit.body.data.id]) {
      await api().delete(`${P}/menus/${id}`).set(bearer((await superAdmin()).token)).expect(200);
    }
  });
});
