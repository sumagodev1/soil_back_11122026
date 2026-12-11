import { describe, expect, it } from 'vitest';
import type { PermissionScope } from '@prisma/client';
import { AccessContext, scopeCovers } from '../../src/shared/access/accessContext';
import { assertOwnership, ownershipFilter, ownershipFilterBy } from '../../src/shared/access/dataScope';
import { escalationGuard } from '../../src/shared/access/escalationGuard';
import { signAccessToken, verifyAccessToken } from '../../src/utils/jwt';
import jwt from 'jsonwebtoken';

const ctx = (perms: Record<string, PermissionScope>, isSuperAdmin = false) =>
  new AccessContext({
    userId: 'u1',
    permVersion: 1,
    isSuperAdmin,
    roles: [],
    permissions: new Map(Object.entries(perms)),
  });

describe('AccessContext', () => {
  const editor = ctx({ 'users:list': 'ALL', 'users:edit': 'OWN' });

  it('answers can / canAll / canAny', () => {
    expect(editor.can('users:list')).toBe(true);
    expect(editor.can('users:delete')).toBe(false);
    expect(editor.canAll(['users:list', 'users:edit'])).toBe(true);
    expect(editor.canAll(['users:list', 'users:delete'])).toBe(false);
    expect(editor.canAny(['users:delete', 'users:edit'])).toBe(true);
  });

  it('reports the scope of each permission', () => {
    expect(editor.scopeOf('users:list')).toBe('ALL');
    expect(editor.scopeOf('users:edit')).toBe('OWN');
    expect(editor.scopeOf('roles:list')).toBeNull();
  });

  it('gives a Super Admin every permission with ALL scope', () => {
    const sa = ctx({}, true);
    expect(sa.can('anything:at_all')).toBe(true);
    expect(sa.scopeOf('reports:export')).toBe('ALL');
  });

  it('serialises to a sorted list and a module map', () => {
    expect(editor.toPermissionList()).toEqual([
      { key: 'users:edit', scope: 'OWN' },
      { key: 'users:list', scope: 'ALL' },
    ]);
    expect(editor.toModuleMap()).toEqual({ users: { list: 'ALL', edit: 'OWN' } });
  });

  it('scopeCovers: ALL covers both, OWN covers only OWN', () => {
    expect(scopeCovers('ALL', 'ALL')).toBe(true);
    expect(scopeCovers('ALL', 'OWN')).toBe(true);
    expect(scopeCovers('OWN', 'OWN')).toBe(true);
    expect(scopeCovers('OWN', 'ALL')).toBe(false);
    expect(scopeCovers(null, 'OWN')).toBe(false);
  });
});

describe('data scope (OWN vs ALL)', () => {
  const a = ctx({ 'invoices:list': 'OWN', 'invoices:edit': 'OWN', 'reports:list': 'ALL' });

  it('builds a where-filter for OWN and none for ALL', () => {
    expect(ownershipFilter(a, 'invoices:list')).toEqual({ createdById: 'u1' });
    expect(ownershipFilter(a, 'reports:list')).toEqual({});
    expect(ownershipFilterBy(a, 'invoices:list', 'ownerId')).toEqual({ ownerId: 'u1' });
  });

  it('refuses a permission the user lacks', () => {
    expect(() => ownershipFilter(a, 'invoices:delete')).toThrow(/Missing permission/);
  });

  it('allows own records and refuses others under OWN', () => {
    expect(() => assertOwnership(a, 'invoices:edit', 'u1')).not.toThrow();
    expect(() => assertOwnership(a, 'invoices:edit', 'someone-else')).toThrow(/only covers records you own/);
    expect(() => assertOwnership(a, 'invoices:edit', null)).toThrow();
  });
});

describe('escalation guard: you cannot grant what you do not hold', () => {
  const admin = ctx({ 'users:list': 'ALL', 'users:edit': 'OWN' });

  it('allows grants within your own permissions and scope', () => {
    expect(() =>
      escalationGuard.assertCanGrant(admin, [
        { key: 'users:list', scope: 'ALL' },
        { key: 'users:list', scope: 'OWN' },
        { key: 'users:edit', scope: 'OWN' },
      ]),
    ).not.toThrow();
  });

  it('refuses a permission you lack, or a wider scope than yours', () => {
    expect(() => escalationGuard.assertCanGrant(admin, [{ key: 'roles:delete', scope: 'ALL' }])).toThrow(/roles:delete/);
    expect(() => escalationGuard.assertCanGrant(admin, [{ key: 'users:edit', scope: 'ALL' }])).toThrow(/users:edit \(ALL\)/);
  });

  it('lets a Super Admin grant anything', () => {
    expect(() => escalationGuard.assertCanGrant(ctx({}, true), [{ key: 'roles:delete', scope: 'ALL' }])).not.toThrow();
  });
});

describe('JWT access tokens', () => {
  it('round-trips the session claims', () => {
    const { token, expiresIn } = signAccessToken({ userId: 'u1', sessionId: 's1', permVersion: 4 });
    expect(expiresIn).toBeGreaterThan(0);
    expect(verifyAccessToken(token)).toMatchObject({ sub: 'u1', sid: 's1', pv: 4 });
  });

  it('rejects tampered, foreign and "none" tokens', () => {
    const { token } = signAccessToken({ userId: 'u1', sessionId: 's1', permVersion: 1 });
    const [h, p] = token.split('.');
    expect(() => verifyAccessToken(`${h}.${p}.invalidsignature`)).toThrow(expect.objectContaining({ code: 'INVALID_TOKEN' }));

    const foreign = jwt.sign({ sid: 's', pv: 1 }, 'another-secret-another-secret-another-secret', { subject: 'u1' });
    expect(() => verifyAccessToken(foreign)).toThrow(expect.objectContaining({ code: 'INVALID_TOKEN' }));

    const none = jwt.sign({ sid: 's', pv: 1, sub: 'u1' }, '', { algorithm: 'none' });
    expect(() => verifyAccessToken(none)).toThrow(expect.objectContaining({ code: 'INVALID_TOKEN' }));
  });

  it('reports expiry as TOKEN_EXPIRED', () => {
    const expired = jwt.sign({ sid: 's', pv: 1, exp: Math.floor(Date.now() / 1000) - 10 }, process.env.JWT_ACCESS_SECRET!, {
      subject: 'u1',
      issuer: process.env.JWT_ISSUER ?? 'rbac-api',
      audience: process.env.JWT_AUDIENCE ?? 'rbac-client',
    });
    expect(() => verifyAccessToken(expired)).toThrow(expect.objectContaining({ code: 'TOKEN_EXPIRED' }));
  });
});
