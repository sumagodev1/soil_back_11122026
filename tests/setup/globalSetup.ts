import { execSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { applyTestEnv, TEST_SCHEMA } from './testEnv';

/**
 * Runs once before all test files: rebuilds the `rbac_test` schema from the migrations and seeds it
 * (actions, modules, permissions, the three system roles, menus and the test Super Admin).
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  applyTestEnv();
  const url = new URL(process.env.DATABASE_URL!);
  // Hard guard: this setup may only ever drop the dedicated test schema.
  if (url.searchParams.get('schema') !== TEST_SCHEMA) throw new Error(`Refusing to reset schema other than ${TEST_SCHEMA}`);

  // The reset is repeated once on failure: the local "prisma dev" Postgres occasionally drops a
  // prepared statement mid-migration ("prepared statement sN does not exist"), which leaves the
  // migration half-applied. Dropping the schema and running it again recovers from that.
  for (let attempt = 1; ; attempt++) {
    try {
      await resetSchema(url.toString());
      return restoreSearchPath;
    } catch (err) {
      if (attempt >= 2) throw err;
      console.warn(`Test database setup failed (attempt ${attempt}), retrying once…`);
    }
  }
}

/**
 * Teardown. The local "prisma dev" Postgres shares one server session between clients, so the
 * tests' `search_path = rbac_test` would otherwise leak into the next tool that connects (a
 * `prisma migrate deploy` run afterwards created its tables in rbac_test instead of public).
 */
async function restoreSearchPath(): Promise<void> {
  const prisma = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
  try {
    await prisma.$executeRawUnsafe('SET search_path TO "$user", public');
  } finally {
    await prisma.$disconnect();
  }
}

async function resetSchema(datasourceUrl: string): Promise<void> {
  const prisma = new PrismaClient({ datasourceUrl });
  try {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  } finally {
    await prisma.$disconnect();
  }

  const run = (cmd: string) => execSync(cmd, { stdio: 'pipe', env: process.env, cwd: process.cwd() });
  try {
    run('npx prisma migrate deploy');
    run('npx tsx prisma/seeders/index.ts');
    run('npx tsx prisma/seeders/sct.ts');
  } catch (err) {
    const e = err as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(`Test database setup failed:\n${e.stdout?.toString() ?? ''}\n${e.stderr?.toString() ?? ''}`);
  }
}
