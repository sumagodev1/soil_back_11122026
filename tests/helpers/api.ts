import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { PermissionScope } from '@prisma/client';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { TEST_ADMIN } from '../setup/testEnv';

export const P = '/api/v1';
export const app = createApp();
export const api = () => request(app);
export { prisma, TEST_ADMIN };

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** A unique suffix so test files never collide with each other's data. */
export const uid = () => randomBytes(4).toString('hex');

/** A password that satisfies the policy. */
export const strongPassword = () => `Aa1!${randomBytes(8).toString('base64url')}`;

export interface Session {
  token: string;
  /** The raw `name=value` refresh cookie, ready for a Cookie header. */
  cookie: string;
  user: { id: string; email: string; username: string };
}

export function refreshCookieOf(res: request.Response): string {
  const raw = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const cookie = raw.find((c) => c.startsWith(`${process.env.REFRESH_COOKIE_NAME ?? 'rbac_rt'}=`));
  if (!cookie) throw new Error('No refresh cookie in response');
  return cookie.split(';')[0]!;
}

export async function login(identifier: string, password: string): Promise<Session> {
  const res = await api().post(`${P}/auth/login`).send({ identifier, password });
  if (res.status !== 200) throw new Error(`Login failed for ${identifier}: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.data.accessToken, cookie: refreshCookieOf(res), user: res.body.data.user };
}

let adminSession: Session | null = null;
/**
 * The seeded test Super Admin (one session per test file). Like the frontend, it refreshes its
 * access token when the token has gone stale (e.g. creating a permission bumps every Super Admin's
 * permission version, which makes older tokens TOKEN_STALE).
 */
export async function superAdmin(): Promise<Session> {
  adminSession ??= await login(TEST_ADMIN.email, TEST_ADMIN.password);
  const pv = (JSON.parse(Buffer.from(adminSession.token.split('.')[1]!, 'base64url').toString()) as { pv: number }).pv;
  const { permVersion } = await prisma.user.findUniqueOrThrow({ where: { id: adminSession.user.id }, select: { permVersion: true } });
  if (pv !== permVersion) {
    const res = await api().post(`${P}/auth/refresh`).set('Cookie', adminSession.cookie);
    if (res.status !== 200) throw new Error(`Super Admin refresh failed: ${res.status} ${JSON.stringify(res.body)}`);
    adminSession = { ...adminSession, token: res.body.data.accessToken, cookie: refreshCookieOf(res) };
  }
  return adminSession;
}

export async function permissionIds(keys: string[]): Promise<Map<string, string>> {
  const rows = await prisma.permission.findMany({ where: { key: { in: keys }, deletedAt: null }, select: { id: true, key: true } });
  const missing = keys.filter((k) => !rows.some((r) => r.key === k));
  if (missing.length) throw new Error(`Unknown permission(s): ${missing.join(', ')}`);
  return new Map(rows.map((r) => [r.key, r.id]));
}

export type Grants = Record<string, PermissionScope>;

/** Creates a role through the API (as Super Admin) with exactly these grants. */
export async function createRole(grants: Grants, name = `Role ${uid()}`) {
  const admin = await superAdmin();
  const ids = await permissionIds(Object.keys(grants));
  const res = await api()
    .post(`${P}/roles`)
    .set(bearer(admin.token))
    .send({
      name,
      code: `R_${uid()}`.toUpperCase(),
      permissions: Object.entries(grants).map(([key, scope]) => ({ permissionId: ids.get(key)!, scope })),
    });
  if (res.status !== 201) throw new Error(`createRole: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as { id: string; code: string; name: string };
}

export interface TestUser extends Session {
  password: string;
  roleId: string | null;
}

/**
 * Creates a user (as Super Admin, or as `creator`) holding a fresh role with `grants`,
 * then signs them in. Pass `grants: null` for a user without roles.
 */
export async function createUser(grants: Grants | null, opts: { creator?: Session; roleIds?: string[] } = {}): Promise<TestUser> {
  const creator = opts.creator ?? (await superAdmin());
  const role = grants ? await createRole(grants) : null;
  const password = strongPassword();
  const id = uid();
  const res = await api()
    .post(`${P}/users`)
    .set(bearer(creator.token))
    .send({
      email: `user-${id}@rbac.test`,
      username: `user_${id}`,
      firstName: 'Test',
      lastName: id,
      password,
      roleIds: opts.roleIds ?? (role ? [role.id] : []),
    });
  if (res.status !== 201) throw new Error(`createUser: ${res.status} ${JSON.stringify(res.body)}`);
  const session = await login(res.body.data.email, password);
  return { ...session, password, roleId: role?.id ?? null };
}

/** Role code → id of a seeded role. */
export async function seededRoleId(code: 'SUPER_ADMIN' | 'ADMIN' | 'VIEWER'): Promise<string> {
  const r = await prisma.role.findUniqueOrThrow({ where: { code }, select: { id: true } });
  return r.id;
}
