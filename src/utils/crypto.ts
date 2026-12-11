import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Cryptographically random, URL-safe token (default 48 bytes = 384 bits of entropy). */
export function generateToken(bytes = 48): string {
  return randomBytes(bytes).toString('base64url');
}

/**
 * SHA-256 hex digest. Used to store refresh / reset tokens: the database only ever holds hashes,
 * so a leaked database dump cannot be replayed. (High-entropy random tokens do not need bcrypt.)
 */
export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
