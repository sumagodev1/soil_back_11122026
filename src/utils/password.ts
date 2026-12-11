import bcrypt from 'bcrypt';
import { z } from 'zod';
import { env } from '../config/env';

/**
 * Password policy shared by user creation, reset, change-password and the seeder.
 * 8-128 chars with upper-case, lower-case, digit and symbol. (bcrypt only uses the first 72 bytes,
 * so very long passphrases gain nothing beyond that - 128 is a sane upper bound.)
 */
export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters')
  .regex(/[a-z]/, 'Password must contain a lower-case letter')
  .regex(/[A-Z]/, 'Password must contain an upper-case letter')
  .regex(/[0-9]/, 'Password must contain a number')
  .regex(/[^A-Za-z0-9]/, 'Password must contain a symbol');

export function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, env.BCRYPT_SALT_ROUNDS);
}

export function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}
