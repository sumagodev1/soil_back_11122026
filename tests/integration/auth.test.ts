import { describe, expect, it, vi } from 'vitest';
import { generateToken, sha256 } from '../../src/utils/crypto';
import { api, bearer, createUser, login, P, prisma, refreshCookieOf, strongPassword, superAdmin, TEST_ADMIN } from '../helpers/api';

describe('POST /auth/login', () => {
  it('signs in by email or username and sets an HTTP-only refresh cookie', async () => {
    for (const identifier of [TEST_ADMIN.email, TEST_ADMIN.username]) {
      const res = await api().post(`${P}/auth/login`).send({ identifier, password: TEST_ADMIN.password });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toMatchObject({ tokenType: 'Bearer', user: { email: TEST_ADMIN.email } });
      expect(res.body.data.accessToken).toEqual(expect.any(String));
      expect(res.body.data).not.toHaveProperty('refreshToken'); // only in the cookie
      const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).join(';');
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Strict/i);
      expect(cookie).toMatch(/Path=\/api\/v1\/auth/);
    }
  });

  it('returns the same error for an unknown user and a wrong password', async () => {
    const unknown = await api().post(`${P}/auth/login`).send({ identifier: 'nobody@rbac.test', password: 'Whatever#1' });
    const wrong = await api().post(`${P}/auth/login`).send({ identifier: TEST_ADMIN.email, password: 'Wrong#Pass1' });
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body.error.message).toBe(wrong.body.error.message);
  });

  it('validates the body (422 with field details)', async () => {
    const res = await api().post(`${P}/auth/login`).send({ identifier: '' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.map((d: { field: string }) => d.field)).toEqual(expect.arrayContaining(['body.identifier', 'body.password']));
    expect(res.body.error.requestId).toEqual(expect.any(String));
  });

  it('rejects unknown fields (strict schemas)', async () => {
    const res = await api().post(`${P}/auth/login`).send({ identifier: 'a', password: 'b', isAdmin: true });
    expect(res.status).toBe(422);
  });

  it('locks the account after 5 failed attempts, and records every attempt', async () => {
    const u = await createUser(null);
    for (let i = 0; i < 5; i++) {
      const r = await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: 'Wrong#Pass1' });
      expect(r.status).toBe(401);
    }
    const locked = await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: u.password });
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');

    const attempts = await prisma.loginAttempt.findMany({ where: { userId: u.user.id }, orderBy: { createdAt: 'asc' } });
    expect(attempts.map((a) => a.failureReason)).toEqual([null, ...Array(5).fill('INVALID_PASSWORD'), 'ACCOUNT_LOCKED']);

    // An administrator can unlock it.
    const admin = await superAdmin();
    expect((await api().post(`${P}/users/${u.user.id}/unlock`).set(bearer(admin.token))).status).toBe(200);
    expect((await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: u.password })).status).toBe(200);
  });

  it('refuses a deactivated account', async () => {
    const u = await createUser(null);
    const admin = await superAdmin();
    await api().patch(`${P}/users/${u.user.id}/status`).set(bearer(admin.token)).send({ isActive: false }).expect(200);
    const res = await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: u.password });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_INACTIVE');
    // ...and its existing access token stops working at once.
    expect((await api().get(`${P}/me`).set(bearer(u.token))).body.error.code).toBe('ACCOUNT_INACTIVE');
  });
});

describe('authenticated requests', () => {
  it('needs a Bearer token', async () => {
    expect((await api().get(`${P}/me`)).status).toBe(401);
    expect((await api().get(`${P}/me`).set('Authorization', 'Basic abc')).status).toBe(401);
    const bad = await api().get(`${P}/me`).set(bearer('not.a.jwt'));
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('INVALID_TOKEN');
  });

  it('GET /me returns the profile without secrets', async () => {
    const admin = await superAdmin();
    const res = await api().get(`${P}/me`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ email: TEST_ADMIN.email, username: TEST_ADMIN.username });
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|password_hash/);
  });
});

describe('POST /auth/refresh (rotation + reuse detection)', () => {
  it('rotates the refresh token and issues a new access token', async () => {
    const u = await createUser(null);
    const r1 = await api().post(`${P}/auth/refresh`).set('Cookie', u.cookie);
    expect(r1.status).toBe(200);
    const next = refreshCookieOf(r1);
    expect(next).not.toBe(u.cookie);
    expect((await api().get(`${P}/me`).set(bearer(r1.body.data.accessToken))).status).toBe(200);

    // The new cookie works once more.
    const r2 = await api().post(`${P}/auth/refresh`).set('Cookie', next);
    expect(r2.status).toBe(200);
  });

  it('replaying an already-rotated token revokes the whole session', async () => {
    const u = await createUser(null);
    const r1 = await api().post(`${P}/auth/refresh`).set('Cookie', u.cookie);
    const current = refreshCookieOf(r1);

    const replay = await api().post(`${P}/auth/refresh`).set('Cookie', u.cookie);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('TOKEN_REUSE_DETECTED');

    // The legitimate holder's token of the same family is dead too, and so is the access token.
    expect((await api().post(`${P}/auth/refresh`).set('Cookie', current)).status).toBe(401);
    expect((await api().get(`${P}/me`).set(bearer(r1.body.data.accessToken))).body.error.code).toBe('SESSION_REVOKED');
    expect(await prisma.auditLog.count({ where: { action: 'AUTH_TOKEN_REUSE_DETECTED', actorId: u.user.id } })).toBe(1);
  });

  it('rejects a missing or unknown cookie', async () => {
    expect((await api().post(`${P}/auth/refresh`)).status).toBe(401);
    const res = await api().post(`${P}/auth/refresh`).set('Cookie', 'rbac_rt=forged-value-that-does-not-exist');
    expect(res.body.error.code).toBe('INVALID_REFRESH_TOKEN');
  });
});

describe('logout', () => {
  it('POST /auth/logout ends this session only', async () => {
    const u = await createUser(null);
    const other = await login(u.user.email, u.password);
    const res = await api().post(`${P}/auth/logout`).set('Cookie', u.cookie);
    expect(res.status).toBe(200);
    expect((await api().get(`${P}/me`).set(bearer(u.token))).body.error.code).toBe('SESSION_REVOKED');
    expect((await api().get(`${P}/me`).set(bearer(other.token))).status).toBe(200);
  });

  it('POST /auth/logout-all ends every session', async () => {
    const u = await createUser(null);
    const other = await login(u.user.email, u.password);
    const res = await api().post(`${P}/auth/logout-all`).set(bearer(u.token));
    expect(res.status).toBe(200);
    expect(res.body.data.sessionsRevoked).toBe(2);
    expect((await api().get(`${P}/me`).set(bearer(other.token))).status).toBe(401);
  });
});

describe('passwords', () => {
  it('PUT /auth/change-password keeps this session and ends the others', async () => {
    const u = await createUser(null);
    const other = await login(u.user.email, u.password);
    const next = strongPassword();

    const wrong = await api()
      .put(`${P}/auth/change-password`)
      .set(bearer(u.token))
      .send({ currentPassword: 'Wrong#Pass1', newPassword: next, confirmPassword: next });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details).toEqual([{ field: 'currentPassword', message: 'Incorrect password' }]);

    const res = await api()
      .put(`${P}/auth/change-password`)
      .set(bearer(u.token))
      .send({ currentPassword: u.password, newPassword: next, confirmPassword: next });
    expect(res.status).toBe(200);
    expect(res.body.data.sessionsRevoked).toBe(1);
    expect((await api().get(`${P}/me`).set(bearer(res.body.data.accessToken))).status).toBe(200);
    expect((await api().get(`${P}/me`).set(bearer(other.token))).status).toBe(401);
    expect((await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: u.password })).status).toBe(401);
    expect((await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: next })).status).toBe(200);
  });

  it('forgot-password answers the same for known and unknown emails', async () => {
    const u = await createUser(null);
    const known = await api().post(`${P}/auth/forgot-password`).send({ email: u.user.email });
    const unknown = await api().post(`${P}/auth/forgot-password`).send({ email: 'ghost@rbac.test' });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.body.message).toBe(unknown.body.message);
    // The token is created after the response (so timing reveals nothing): wait for it.
    await vi.waitFor(async () => expect(await prisma.passwordResetToken.count({ where: { userId: u.user.id } })).toBe(1), { timeout: 5000 });
  });

  it('reset-password: a valid token works once and signs out every session', async () => {
    const u = await createUser(null);
    const raw = generateToken();
    await prisma.passwordResetToken.create({
      data: { userId: u.user.id, tokenHash: sha256(raw), expiresAt: new Date(Date.now() + 10 * 60_000) },
    });
    const next = strongPassword();
    const ok = await api().post(`${P}/auth/reset-password`).send({ token: raw, newPassword: next, confirmPassword: next });
    expect(ok.status).toBe(200);
    expect((await api().get(`${P}/me`).set(bearer(u.token))).status).toBe(401);
    expect((await api().post(`${P}/auth/login`).send({ identifier: u.user.email, password: next })).status).toBe(200);

    const again = await api().post(`${P}/auth/reset-password`).send({ token: raw, newPassword: next, confirmPassword: next });
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('INVALID_RESET_TOKEN');
  });

  it('reset-password refuses an expired token', async () => {
    const u = await createUser(null);
    const raw = generateToken();
    await prisma.passwordResetToken.create({ data: { userId: u.user.id, tokenHash: sha256(raw), expiresAt: new Date(Date.now() - 1000) } });
    const next = strongPassword();
    const res = await api().post(`${P}/auth/reset-password`).send({ token: raw, newPassword: next, confirmPassword: next });
    expect(res.body.error.code).toBe('INVALID_RESET_TOKEN');
  });
});

describe('sessions (GET/DELETE /me/sessions)', () => {
  it('lists sessions, marks the current one, and revokes another', async () => {
    const u = await createUser(null);
    const other = await login(u.user.email, u.password);
    const list = await api().get(`${P}/me/sessions`).set(bearer(u.token));
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(2);
    expect(list.body.data.filter((s: { current: boolean }) => s.current)).toHaveLength(1);

    const target = list.body.data.find((s: { current: boolean }) => !s.current);
    expect((await api().delete(`${P}/me/sessions/${target.id}`).set(bearer(u.token))).status).toBe(200);
    expect((await api().get(`${P}/me`).set(bearer(other.token))).status).toBe(401);
    expect((await api().get(`${P}/me`).set(bearer(u.token))).status).toBe(200);
  });
});
