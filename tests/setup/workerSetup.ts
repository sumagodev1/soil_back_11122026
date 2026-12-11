import { afterAll } from 'vitest';
import { applyTestEnv } from './testEnv';

// Runs in every test worker before the test file is imported, so src/config/env.ts sees the test values.
applyTestEnv();

afterAll(async () => {
  const { prisma } = await import('../../src/database/prisma');
  await prisma.$disconnect();
});
