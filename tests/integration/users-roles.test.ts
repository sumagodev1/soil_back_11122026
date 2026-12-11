import { describe, expect, it } from 'vitest';
import { api, bearer, createRole, createUser, P, permissionIds, prisma, seededRoleId, strongPassword, superAdmin, uid } from '../helpers/api';

describe('Users API', () => {
  it('creates a user, hashes the password, records who created it, and audits it', async () => {
    const admin = await superAdmin();
    const id = uid();
    const password = strongPassword();
    const res = await api()
      .post(`${P}/users`)
      .set(bearer(admin.token))
      .send({ email: `Mixed.Case-${id}@RBAC.test`, username: `new_${id}`, firstName: 'New', password, roleIds: [await seededRoleId('VIEWER')] });
    expect(res.status).toBe(201);
    expect(res.body.data.email).toBe(`mixed.case-${id}@rbac.test`); // normalised
    expect(res.body.data.roles.map((r: { code: string }) => r.code)).toEqual(['VIEWER']);
    expect(JSON.stringify(res.body)).not.toContain(password);

    const row = await prisma.user.findUniqueOrThrow({ where: { id: res.body.data.id } });
    expect(row.passwordHash).toMatch(/^\$2[aby]\$/);
    expect(row.createdById).toBe(admin.user.id);
    expect(await prisma.auditLog.count({ where: { action: 'USER_CREATED', entityId: row.id } })).toBe(1);
  });

  it('refuses duplicates (409), weak passwords and unknown roles', async () => {
    const admin = await superAdmin();
    const u = await createUser(null);
    const dup = await api()
      .post(`${P}/users`)
      .set(bearer(admin.token))
      .send({ email: u.user.email, username: `other_${uid()}`, firstName: 'X', password: strongPassword() });
    expect(dup.status).toBe(409);

    const weak = await api()
      .post(`${P}/users`)
      .set(bearer(admin.token))
      .send({ email: `w-${uid()}@rbac.test`, username: `w_${uid()}`, firstName: 'X', password: 'password' });
    expect(weak.status).toBe(422);
    expect(weak.body.error.details.some((d: { field: string }) => d.field === 'body.password')).toBe(true);

    const badRole = await api()
      .post(`${P}/users`)
      .set(bearer(admin.token))
      .send({ email: `r-${uid()}@rbac.test`, username: `r_${uid()}`, firstName: 'X', password: strongPassword(), roleIds: ['00000000-0000-4000-8000-000000000000'] });
    expect(badRole.status).toBe(404);
  });

  it('lists with search, filters, sorting and pagination meta', async () => {
    const admin = await superAdmin();
    const tag = uid();
    for (let i = 0; i < 3; i++) {
      await api()
        .post(`${P}/users`)
        .set(bearer(admin.token))
        .send({ email: `page-${tag}-${i}@rbac.test`, username: `page_${tag}_${i}`, firstName: `Pager${i}`, lastName: tag, password: strongPassword(), isActive: i !== 2 })
        .expect(201);
    }
    const page1 = await api().get(`${P}/users`).query({ search: tag, limit: 2, sortBy: 'username', sortOrder: 'asc' }).set(bearer(admin.token));
    expect(page1.status).toBe(200);
    expect(page1.body.meta).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2 });
    expect(page1.body.data.map((u: { username: string }) => u.username)).toEqual([`page_${tag}_0`, `page_${tag}_1`]);

    const page2 = await api().get(`${P}/users`).query({ search: tag, limit: 2, page: 2, sortBy: 'username', sortOrder: 'asc' }).set(bearer(admin.token));
    expect(page2.body.data.map((u: { username: string }) => u.username)).toEqual([`page_${tag}_2`]);

    const inactive = await api().get(`${P}/users`).query({ search: tag, status: 'inactive' }).set(bearer(admin.token));
    expect(inactive.body.meta.total).toBe(1);

    expect((await api().get(`${P}/users`).query({ sortBy: 'passwordHash' }).set(bearer(admin.token))).status).toBe(422);
    expect((await api().get(`${P}/users`).query({ limit: 500 }).set(bearer(admin.token))).status).toBe(422);
  });

  it('updates only the given fields and audits old → new values', async () => {
    const admin = await superAdmin();
    const u = await createUser(null);
    const res = await api().put(`${P}/users/${u.user.id}`).set(bearer(admin.token)).send({ firstName: 'Changed', phone: '+91 98765 43210' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ firstName: 'Changed', phone: '+91 98765 43210', email: u.user.email });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'USER_UPDATED', entityId: u.user.id } });
    expect(log.oldValues).toMatchObject({ firstName: 'Test' });
    expect(log.newValues).toMatchObject({ firstName: 'Changed' });
  });

  it('admin reset-password signs the user out everywhere', async () => {
    const admin = await superAdmin();
    const u = await createUser(null);
    const next = strongPassword();
    await api().post(`${P}/users/${u.user.id}/reset-password`).set(bearer(admin.token)).send({ newPassword: next, confirmPassword: next }).expect(200);
    expect((await api().get(`${P}/me`).set(bearer(u.token))).status).toBe(401);
    expect((await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: next })).status).toBe(200);
  });

  it('soft-deletes and restores; deleted users cannot sign in and appear only in the deleted list', async () => {
    const admin = await superAdmin();
    const u = await createUser(null);
    await api().delete(`${P}/users/${u.user.id}`).set(bearer(admin.token)).expect(200);

    expect((await api().get(`${P}/users/${u.user.id}`).set(bearer(admin.token))).status).toBe(404);
    expect((await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: u.password })).status).toBe(401);
    expect((await api().get(`${P}/me`).set(bearer(u.token))).status).toBe(401);

    const deleted = await api().get(`${P}/users`).query({ deleted: 'true', search: u.user.username }).set(bearer(admin.token));
    expect(deleted.body.data.map((x: { id: string }) => x.id)).toEqual([u.user.id]);

    await api().post(`${P}/users/${u.user.id}/restore`).set(bearer(admin.token)).expect(200);
    expect((await api().get(`${P}/users/${u.user.id}`).set(bearer(admin.token))).status).toBe(200);
  });

  it('listing deleted users needs users:delete', async () => {
    const lister = await createUser({ 'users:list': 'ALL' });
    expect((await api().get(`${P}/users`).query({ deleted: 'true' }).set(bearer(lister.token))).status).toBe(403);
  });

  it('GET /users/:id/access returns the merged effective permissions', async () => {
    const admin = await superAdmin();
    const a = await createRole({ 'users:list': 'OWN', 'roles:list': 'ALL' });
    const b = await createRole({ 'users:list': 'ALL' });
    const u = await createUser(null, { roleIds: [a.id, b.id] });
    const res = await api().get(`${P}/users/${u.user.id}/access`).set(bearer(admin.token));
    expect(res.body.data.permissions).toEqual([
      { key: 'roles:list', scope: 'ALL' },
      { key: 'users:list', scope: 'ALL' },
    ]);
  });

  it('rejects malformed ids with 422', async () => {
    const admin = await superAdmin();
    expect((await api().get(`${P}/users/not-a-uuid`).set(bearer(admin.token))).status).toBe(422);
  });
});

describe('Roles API', () => {
  it('creates a role with grants, normalises the code, and returns its permissions', async () => {
    const admin = await superAdmin();
    const ids = await permissionIds(['users:list', 'users:edit']);
    const code = `content_editor_${uid()}`;
    const res = await api()
      .post(`${P}/roles`)
      .set(bearer(admin.token))
      .send({ name: 'Content Editor', code, permissions: [{ permissionId: ids.get('users:list') }, { permissionId: ids.get('users:edit'), scope: 'OWN' }] });
    expect(res.status).toBe(201);
    expect(res.body.data.code).toBe(code.toUpperCase());

    const perms = await api().get(`${P}/roles/${res.body.data.id}/permissions`).set(bearer(admin.token));
    expect(perms.status).toBe(200);
    const grants = (perms.body.data.permissions ?? perms.body.data).map((g: { key?: string; permission?: { key: string }; scope: string }) => [
      g.key ?? g.permission?.key,
      g.scope,
    ]);
    expect(grants).toEqual(expect.arrayContaining([['users:list', 'ALL'], ['users:edit', 'OWN']]));
  });

  it('refuses duplicate codes and duplicate permission ids', async () => {
    const admin = await superAdmin();
    const r = await createRole({});
    const dup = await api().post(`${P}/roles`).set(bearer(admin.token)).send({ name: 'Dup', code: r.code });
    expect(dup.status).toBe(409);
    const ids = await permissionIds(['users:list']);
    const twice = await api()
      .post(`${P}/roles`)
      .set(bearer(admin.token))
      .send({ name: 'Twice', code: `T_${uid()}`, permissions: [{ permissionId: ids.get('users:list') }, { permissionId: ids.get('users:list') }] });
    expect(twice.status).toBe(422);
  });

  it('protects system roles', async () => {
    const admin = await superAdmin();
    const sa = await seededRoleId('SUPER_ADMIN');
    const adm = await seededRoleId('ADMIN');
    expect((await api().put(`${P}/roles/${adm}`).set(bearer(admin.token)).send({ name: 'Renamed' })).body.error.message).toMatch(/cannot be renamed/);
    expect((await api().patch(`${P}/roles/${adm}/status`).set(bearer(admin.token)).send({ isActive: false })).status).toBe(400);
    expect((await api().delete(`${P}/roles/${adm}`).set(bearer(admin.token))).status).toBe(400);
    const saPerms = await api().put(`${P}/roles/${sa}/permissions`).set(bearer(admin.token)).send({ permissions: [] });
    expect(saPerms.status).toBe(400);
    expect(saPerms.body.error.message).toMatch(/implicitly holds every permission/);
  });

  it('a role in use cannot be deleted; an unused one is soft-deleted and restorable', async () => {
    const admin = await superAdmin();
    const used = await createUser({ 'users:list': 'ALL' });
    const inUse = await api().delete(`${P}/roles/${used.roleId}`).set(bearer(admin.token));
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.message).toMatch(/assigned to 1 user/);

    const free = await createRole({ 'users:list': 'ALL' });
    await api().delete(`${P}/roles/${free.id}`).set(bearer(admin.token)).expect(200);
    expect((await api().get(`${P}/roles/${free.id}`).set(bearer(admin.token))).status).toBe(404);
    await api().post(`${P}/roles/${free.id}/restore`).set(bearer(admin.token)).expect(200);
    expect((await api().get(`${P}/roles/${free.id}`).set(bearer(admin.token))).status).toBe(200);
  });

  it('deactivating a role removes its permissions from its users', async () => {
    const admin = await superAdmin();
    const u = await createUser({ 'roles:list': 'ALL' });
    await api().patch(`${P}/roles/${u.roleId}/status`).set(bearer(admin.token)).send({ isActive: false }).expect(200);
    const r = await api().post(`${P}/auth/refresh`).set('Cookie', u.cookie);
    expect((await api().get(`${P}/roles`).set(bearer(r.body.data.accessToken))).status).toBe(403);
  });

  it('GET /roles/:id/users lists members with paging', async () => {
    const admin = await superAdmin();
    const role = await createRole({ 'users:list': 'ALL' });
    await createUser(null, { roleIds: [role.id] });
    await createUser(null, { roleIds: [role.id] });
    const res = await api().get(`${P}/roles/${role.id}/users`).query({ limit: 1 }).set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ total: 2, totalPages: 2 });
  });

  it('GET /permissions/matrix describes modules × actions with the role grants', async () => {
    const admin = await superAdmin();
    const role = await createRole({ 'users:edit': 'OWN' });
    const res = await api().get(`${P}/permissions/matrix`).query({ roleId: role.id }).set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body.data)).toContain('users:edit');
  });
});
