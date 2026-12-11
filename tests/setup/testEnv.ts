import { config as loadDotenv } from 'dotenv';

/**
 * Test configuration. Tests never use the development data:
 *  - the database URL from .env is reused, but pointed at a separate Postgres schema, `rbac_test`,
 *    which is dropped and rebuilt (migrations + seed) at the start of every run;
 *  - the seeded Super Admin gets test-only credentials defined here, not the ones in .env.
 */
export const TEST_SCHEMA = 'rbac_test';

export const TEST_ADMIN = {
  email: 'superadmin@rbac.test',
  username: 'testsuperadmin',
  password: 'Test#Admin2026',
} as const;

/** The origin the tests send with requests that need one (must be in CORS_ORIGINS). */
export const TEST_ORIGIN = 'http://localhost:5173';

export function testDatabaseUrl(base: string | undefined): string {
  if (!base) throw new Error('DATABASE_URL is not set (copy backend/.env.example to backend/.env)');
  const url = new URL(base);
  url.searchParams.set('schema', TEST_SCHEMA);
  return url.toString();
}

/** Sets process.env for the test run. Idempotent; safe to call from global setup and every worker. */
export function applyTestEnv(): void {
  if (process.env.RBAC_TEST_ENV_APPLIED === '1') return;
  loadDotenv({ quiet: true });
  process.env.DATABASE_URL = testDatabaseUrl(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL);
  Object.assign(process.env, {
    NODE_ENV: 'test', // also disables rate limiting
    LOG_LEVEL: 'silent',
    BCRYPT_SALT_ROUNDS: '10', // fast hashing in tests
    SMTP_HOST: '', // e-mails go to the (silent) log, never out
    CORS_ORIGINS: TEST_ORIGIN,
    API_PREFIX: '/api/v1',
    MAX_FAILED_LOGIN_ATTEMPTS: '5',
    ACCOUNT_LOCK_MINUTES: '15',
    SEED_ADMIN_EMAIL: TEST_ADMIN.email,
    SEED_ADMIN_USERNAME: TEST_ADMIN.username,
    SEED_ADMIN_PASSWORD: TEST_ADMIN.password,
    RBAC_TEST_ENV_APPLIED: '1',
  });
  // A short, valid secret if .env has none (e.g. in CI).
  if (!process.env.JWT_ACCESS_SECRET || process.env.JWT_ACCESS_SECRET.length < 32) {
    process.env.JWT_ACCESS_SECRET = 'test-only-secret-0123456789abcdefghijklmnopqrstuvwxyz';
  }
}
