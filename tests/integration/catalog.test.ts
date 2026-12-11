import { describe, expect, it } from 'vitest';
import { api, bearer, createRole, createUser, P, permissionIds, prisma, refreshCookieOf, superAdmin, uid, type TestUser } from '../helpers/api';

/** Module status/delete bumps everybody's permission version: re-issue a user's access token. */
async function refreshed(u: TestUser): Promise<TestUser> {
  const res = await api().post(`${P}/auth/refresh`).set('Cookie', u.cookie);
  expect(res.status).toBe(200);
  return { ...u, token: res.body.data.accessToken, cookie: refreshCookieOf(res) };
}

async function createModule(body: Record<string, unknown>) {
  const admin = await superAdmin();
  const res = await api().post(`${P}/modules`).set(bearer(admin.token)).send(body);
  if (res.status !== 201) throw new Error(`createModule: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as { id: string; code: string; isActive: boolean; childCount: number };
}

async function systemModuleId(code: string) {
  return (await prisma.module.findUniqueOrThrow({ where: { code }, select: { id: true } })).id;
}

describe('Modules API', () => {
  it('creates a module and generates one permission per action', async () => {
    const code = `Reports_${uid()}`;
    const m = await createModule({ code, name: 'Reports', actions: ['view', 'list', 'export', 'list'] });
    expect(m.code).toBe(code.toLowerCase());
    const perms = await prisma.permission.findMany({ where: { moduleId: m.id }, select: { key: true }, orderBy: { key: 'asc' } });
    expect(perms.map((p) => p.key)).toEqual([`${m.code}:export`, `${m.code}:list`, `${m.code}:view`]);
    expect(await prisma.auditLog.count({ where: { action: 'MODULE_CREATED', entityId: m.id } })).toBe(1);
  });

  it('validates the code, unknown actions and duplicate codes', async () => {
    const admin = await superAdmin();
    const bad = await api().post(`${P}/modules`).set(bearer(admin.token)).send({ code: '1bad-code', name: 'Bad' });
    expect(bad.status).toBe(422);
    const unknownAction = await api().post(`${P}/modules`).set(bearer(admin.token)).send({ code: `m_${uid()}`, name: 'Teleporter', actions: ['teleport'] });
    expect(unknownAction.status).toBe(404);
    const dup = await api().post(`${P}/modules`).set(bearer(admin.token)).send({ code: 'users', name: 'Users again' });
    expect(dup.status).toBe(409);
  });

  it('builds a tree and refuses to move a module under its own descendant', async () => {
    const admin = await superAdmin();
    const parent = await createModule({ code: `p_${uid()}`, name: 'Parent' });
    const child = await createModule({ code: `c_${uid()}`, name: 'Child', parentId: parent.id });

    const tree = await api().get(`${P}/modules/tree`).set(bearer(admin.token));
    const node = (tree.body.data as { id: string; children: { id: string }[] }[]).find((n) => n.id === parent.id);
    expect(node?.children.map((c) => c.id)).toEqual([child.id]);

    const loop = await api().put(`${P}/modules/${parent.id}`).set(bearer(admin.token)).send({ parentId: child.id });
    expect(loop.status).toBe(400);
    expect(loop.body.error.message).toMatch(/under itself or one of its descendants/);
  });

  it('a module with sub-modules cannot be deleted (409); system modules are protected (400)', async () => {
    const admin = await superAdmin();
    const parent = await createModule({ code: `p_${uid()}`, name: 'Parent' });
    await createModule({ code: `c_${uid()}`, name: 'Child', parentId: parent.id });
    const withChildren = await api().delete(`${P}/modules/${parent.id}`).set(bearer(admin.token));
    expect(withChildren.status).toBe(409);
    expect(withChildren.body.error.message).toBe('Delete or move the sub-modules first');

    const users = await systemModuleId('users');
    expect((await api().patch(`${P}/modules/${users}/status`).set(bearer(admin.token)).send({ isActive: false })).status).toBe(400);
    expect((await api().delete(`${P}/modules/${users}`).set(bearer(admin.token))).status).toBe(400);
  });

  it('deactivating a module switches its permissions off for everyone; activating switches them back on', async () => {
    const m = await createModule({ code: `inv_${uid()}`, name: 'Inventory', actions: ['list'] });
    let u = await createUser({ [`${m.code}:list`]: 'ALL' });
    const keys = async () => ((await api().get(`${P}/me/access`).set(bearer(u.token))).body.data.permissions as { key: string }[]).map((p) => p.key);
    expect(await keys()).toEqual([`${m.code}:list`]);

    await api().patch(`${P}/modules/${m.id}/status`).set(bearer((await superAdmin()).token)).send({ isActive: false }).expect(200);
    expect((await api().get(`${P}/me/access`).set(bearer(u.token))).body.error.code).toBe('TOKEN_STALE');
    u = await refreshed(u);
    expect(await keys()).toEqual([]);

    await api().patch(`${P}/modules/${m.id}/status`).set(bearer((await superAdmin()).token)).send({ isActive: true }).expect(200);
    u = await refreshed(u);
    expect(await keys()).toEqual([`${m.code}:list`]);
  });

  it('soft-deletes a module with its permissions and restores both (inactive)', async () => {
    const m = await createModule({ code: `tmp_${uid()}`, name: 'Temp', actions: ['view'] });
    await api().delete(`${P}/modules/${m.id}`).set(bearer((await superAdmin()).token)).expect(200);
    expect(await prisma.permission.count({ where: { moduleId: m.id, deletedAt: null } })).toBe(0);

    const admin = await superAdmin();
    expect((await api().get(`${P}/modules/${m.id}`).set(bearer(admin.token))).status).toBe(404);
    const deleted = await api().get(`${P}/modules`).query({ deleted: 'true', search: m.code }).set(bearer(admin.token));
    expect(deleted.body.data.map((x: { id: string }) => x.id)).toEqual([m.id]);

    const restored = await api().post(`${P}/modules/${m.id}/restore`).set(bearer(admin.token));
    expect(restored.status).toBe(200);
    expect(restored.body.data.isActive).toBe(false);
    expect(await prisma.permission.count({ where: { moduleId: m.id, deletedAt: null } })).toBe(1);

    const again = await api().post(`${P}/modules/${m.id}/restore`).set(bearer((await superAdmin()).token));
    expect(again.status).toBe(400);
    expect(again.body.error.message).toBe('Module is not deleted');
  });
});

describe('Permissions & actions API', () => {
  it('creates a permission from module + action; a duplicate is 409', async () => {
    const m = await createModule({ code: `doc_${uid()}`, name: 'Documents' });
    const admin = await superAdmin();
    const action = await prisma.action.findUniqueOrThrow({ where: { code: 'view' } });
    const res = await api().post(`${P}/permissions`).set(bearer(admin.token)).send({ moduleId: m.id, actionId: action.id });
    expect(res.status).toBe(201);
    expect(res.body.data.key).toBe(`${m.code}:view`);

    const dup = await api().post(`${P}/permissions`).set(bearer((await superAdmin()).token)).send({ moduleId: m.id, actionId: action.id });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe(`Permission ${m.code}:view already exists`);
  });

  it('lists permissions filtered by module', async () => {
    const m = await createModule({ code: `f_${uid()}`, name: 'Filtered', actions: ['view', 'list', 'create'] });
    const res = await api().get(`${P}/permissions`).query({ moduleId: m.id, sortBy: 'key', sortOrder: 'asc' }).set(bearer((await superAdmin()).token));
    expect(res.body.meta.total).toBe(3);
    expect(res.body.data.map((p: { key: string }) => p.key)).toEqual([`${m.code}:create`, `${m.code}:list`, `${m.code}:view`]);
  });

  it('system permissions cannot be deactivated or deleted', async () => {
    const admin = await superAdmin();
    const id = (await permissionIds(['users:list'])).get('users:list');
    expect((await api().patch(`${P}/permissions/${id}/status`).set(bearer(admin.token)).send({ isActive: false })).status).toBe(400);
    expect((await api().delete(`${P}/permissions/${id}`).set(bearer(admin.token))).status).toBe(400);
  });

  it('custom actions: create, rename, refuse deletion while used (409), then soft-delete and restore', async () => {
    const admin = await superAdmin();
    const code = `approve_${uid()}`;
    const created = await api().post(`${P}/actions`).set(bearer(admin.token)).send({ code, name: 'Approve' });
    expect(created.status).toBe(201);
    const actionId = created.body.data.id as string;

    await api().put(`${P}/actions/${actionId}`).set(bearer(admin.token)).send({ name: 'Approve request' }).expect(200);
    expect((await api().post(`${P}/actions`).set(bearer(admin.token)).send({ code, name: 'Again' })).status).toBe(409);

    const m = await createModule({ code: `wf_${uid()}`, name: 'Workflow', actions: [code] });
    const used = await api().delete(`${P}/actions/${actionId}`).set(bearer((await superAdmin()).token));
    expect(used.status).toBe(409);
    expect(used.body.error.message).toMatch(/used by 1 permission/);

    const perm = await prisma.permission.findFirstOrThrow({ where: { moduleId: m.id } });
    await api().delete(`${P}/permissions/${perm.id}`).set(bearer((await superAdmin()).token)).expect(200);
    await api().delete(`${P}/actions/${actionId}`).set(bearer((await superAdmin()).token)).expect(200);

    // Soft-deleted: kept, listed under ?deleted=true, gone from the live list and the matrix.
    const a2 = await superAdmin();
    expect((await prisma.action.findUniqueOrThrow({ where: { id: actionId } })).deletedAt).not.toBeNull();
    expect((await api().get(`${P}/actions`).set(bearer(a2.token))).body.data.some((x: { id: string }) => x.id === actionId)).toBe(false);
    expect((await api().get(`${P}/actions`).query({ deleted: 'true' }).set(bearer(a2.token))).body.data.some((x: { id: string }) => x.id === actionId)).toBe(true);
    const matrix = await api().get(`${P}/permissions/matrix`).set(bearer(a2.token));
    expect(matrix.body.data.actions.some((x: { code: string }) => x.code === code)).toBe(false);

    // Re-creating the code is refused with a hint; the deleted permission cannot come back first.
    const again = await api().post(`${P}/actions`).set(bearer(a2.token)).send({ code, name: 'Again' });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/Restore it/);
    const early = await api().post(`${P}/permissions/${perm.id}/restore`).set(bearer(a2.token));
    expect(early.status).toBe(409);
    expect(early.body.error.message).toMatch(/Restore action/);

    await api().post(`${P}/actions/${actionId}/restore`).set(bearer(a2.token)).expect(200);
    const back = await api().post(`${P}/permissions/${perm.id}/restore`).set(bearer(a2.token));
    expect(back.status).toBe(200);
    expect(back.body.data.isActive).toBe(false);
  });

  it('deleted permissions are listed with ?deleted=true and can be restored once', async () => {
    const m = await createModule({ code: `rp_${uid()}`, name: 'Restorable', actions: ['view'] });
    let admin = await superAdmin();
    const perm = await prisma.permission.findFirstOrThrow({ where: { moduleId: m.id } });
    await api().delete(`${P}/permissions/${perm.id}`).set(bearer(admin.token)).expect(200);
    admin = await superAdmin(); // deleting bumps the holders' permission version: take a fresh token

    const deleted = await api().get(`${P}/permissions`).query({ deleted: 'true', moduleId: m.id }).set(bearer(admin.token));
    expect(deleted.body.data.map((p: { id: string }) => p.id)).toEqual([perm.id]);
    expect((await api().get(`${P}/permissions`).query({ moduleId: m.id }).set(bearer(admin.token))).body.meta.total).toBe(0);

    await api().post(`${P}/permissions/${perm.id}/restore`).set(bearer(admin.token)).expect(200);
    const twice = await api().post(`${P}/permissions/${perm.id}/restore`).set(bearer(admin.token));
    expect(twice.status).toBe(400);
  });

  it('listing deleted permissions or actions needs permissions:delete', async () => {
    const u = await createUser({ 'permissions:list': 'ALL' });
    expect((await api().get(`${P}/permissions`).query({ deleted: 'true' }).set(bearer(u.token))).status).toBe(403);
    expect((await api().get(`${P}/actions`).query({ deleted: 'true' }).set(bearer(u.token))).status).toBe(403);
  });

  it('system actions cannot be deleted', async () => {
    const view = await prisma.action.findUniqueOrThrow({ where: { code: 'view' } });
    expect((await api().delete(`${P}/actions/${view.id}`).set(bearer((await superAdmin()).token))).status).toBe(400);
  });
});

describe('Menus API', () => {
  async function createMenu(body: Record<string, unknown>) {
    const res = await api().post(`${P}/menus`).set(bearer((await superAdmin()).token)).send(body);
    if (res.status !== 201) throw new Error(`createMenu: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.data as { id: string; title: string };
  }
  const removeBranch = async (id: string) =>
    api().delete(`${P}/menus/${id}`).query({ cascade: 'true' }).set(bearer((await superAdmin()).token)).expect(200);

  it('deleted items are listed and restored with their sub-items (disabled); a child waits for its parent', async () => {
    const a = await createMenu({ title: `RA ${uid()}` });
    const b = await createMenu({ title: `RB ${uid()}`, parentId: a.id });
    await removeBranch(a.id);
    const admin = await superAdmin();

    const list = await api().get(`${P}/menus/deleted`).set(bearer(admin.token));
    expect(list.status).toBe(200);
    const child = list.body.data.find((m: { id: string }) => m.id === b.id);
    expect(child.parent).toMatchObject({ id: a.id, title: a.title });

    const early = await api().post(`${P}/menus/${b.id}/restore`).set(bearer(admin.token));
    expect(early.status).toBe(409);
    expect(early.body.error.message).toMatch(/Restore its parent/);

    const res = await api().post(`${P}/menus/${a.id}/restore`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ restored: 2 });
    const rows = await prisma.menu.findMany({ where: { id: { in: [a.id, b.id] } } });
    expect(rows.every((r) => r.deletedAt === null && !r.isActive)).toBe(true);
    await removeBranch(a.id);
  });

  it('validates icon and route', async () => {
    const admin = await superAdmin();
    const res = await api().post(`${P}/menus`).set(bearer(admin.token)).send({ title: 'Bad', icon: 'Not An Icon', route: 'no-slash' });
    expect(res.status).toBe(422);
    expect(res.body.error.details.map((d: { field: string }) => d.field)).toEqual(expect.arrayContaining(['body.icon', 'body.route']));
  });

  it('shows a menu only to users holding one of its permissions; a group hides when no child is visible', async () => {
    const ids = await permissionIds(['roles:list']);
    const group = await createMenu({ title: `Group ${uid()}`, icon: 'folder' });
    const child = await createMenu({ title: `Child ${uid()}`, route: '/child', parentId: group.id, permissionIds: [ids.get('roles:list')] });
    try {
      const titles = (nodes: { title: string; children: unknown[] }[]): string[] => nodes.flatMap((n) => [n.title, ...titles(n.children as never)]);
      const without = await createUser({ 'users:list': 'ALL' });
      const withPerm = await createUser({ 'roles:list': 'ALL' });
      const seenWithout = titles((await api().get(`${P}/me/access`).set(bearer(without.token))).body.data.menus);
      const seenWith = titles((await api().get(`${P}/me/access`).set(bearer(withPerm.token))).body.data.menus);
      expect(seenWithout).not.toContain(group.title);
      expect(seenWith).toEqual(expect.arrayContaining([group.title, child.title]));

      // An inactive parent hides its children too.
      await api().patch(`${P}/menus/${group.id}/status`).set(bearer((await superAdmin()).token)).send({ isActive: false }).expect(200);
      const afterHide = titles((await api().get(`${P}/me/access`).set(bearer(withPerm.token))).body.data.menus);
      expect(afterHide).not.toContain(child.title);
    } finally {
      await removeBranch(group.id);
    }
  });

  it('reorder rejects loops (400); delete with children needs cascade (409 → 200)', async () => {
    const a = await createMenu({ title: `A ${uid()}` });
    const b = await createMenu({ title: `B ${uid()}`, parentId: a.id });
    const admin = await superAdmin();
    try {
      const loop = await api()
        .put(`${P}/menus/reorder`)
        .set(bearer(admin.token))
        .send({ items: [{ id: a.id, parentId: b.id, sortOrder: 0 }] });
      expect(loop.status).toBe(400);
      expect(loop.body.error.message).toMatch(/would create a loop/);

      const ok = await api()
        .put(`${P}/menus/reorder`)
        .set(bearer(admin.token))
        .send({ items: [{ id: b.id, parentId: null, sortOrder: 5 }, { id: a.id, parentId: b.id, sortOrder: 0 }] });
      expect(ok.status).toBe(200);
      expect((await prisma.menu.findUniqueOrThrow({ where: { id: a.id } })).parentId).toBe(b.id);

      const refused = await api().delete(`${P}/menus/${b.id}`).set(bearer(admin.token));
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toMatch(/1 sub-item/);
    } finally {
      await removeBranch(b.id);
    }
    expect(await prisma.menu.count({ where: { id: { in: [a.id, b.id] }, deletedAt: null } })).toBe(0);
  });
});

describe('catalog permissions are enforced', () => {
  it('a user with only modules:list cannot create modules', async () => {
    const u = await createUser({ 'modules:list': 'ALL' });
    expect((await api().get(`${P}/modules`).set(bearer(u.token))).status).toBe(200);
    expect((await api().post(`${P}/modules`).set(bearer(u.token)).send({ code: `x_${uid()}`, name: 'Xmod' })).status).toBe(403);
  });

  it('the matrix with a roleId also needs roles:view', async () => {
    const role = await createRole({});
    const u = await createUser({ 'permissions:list': 'ALL' });
    expect((await api().get(`${P}/permissions/matrix`).set(bearer(u.token))).status).toBe(200);
    expect((await api().get(`${P}/permissions/matrix`).query({ roleId: role.id }).set(bearer(u.token))).status).toBe(403);
  });
});
