import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { Request, Response } from 'express';
import { prisma } from '../../database/prisma';
import { authenticate } from '../../middleware/authenticate';
import { AppError, ValidationError } from '../../shared/errors/AppError';
import { logger } from '../../utils/logger';
import { idempotencyKey } from '../commerce/commerce.validator';
import { duplicateSubmission } from '../field-work/visits.shared';

/**
 * 🔒 Idempotency-Key replay for Farmer App submits (F5.7 register plantation, F6.4 complete activity). Only when the
 * header is present: one sct_idempotency_records row per (user, scope, key).
 *  - DONE + same body → the stored response is replayed (no side effects);
 *  - DONE + another body → 409 DUPLICATE_SUBMISSION;
 *  - PENDING younger than 2 minutes → 409 CONFLICT; an older PENDING row is taken over;
 *  - none → a PENDING row; a 2xx response stores DONE, any other response removes the row (the key can be retried).
 * Rows older than 30 days are removed lazily (the caller's own, on insert).
 */

const PENDING_HOLD_MS = 2 * 60_000;
const KEEP_DAYS = 30;
const STILL_PROCESSING = 'This request is still being processed. Try again in a moment.';

/** JSON with object keys sorted (arrays keep their order). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object' && !(v instanceof Date))
    return `{${Object.keys(v as Record<string, unknown>)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v ?? null);
}
export const requestHash = (body: unknown) =>
  createHash('sha256')
    .update(canonical(body ?? {}))
    .digest('hex');

const stillProcessing = () => new AppError(409, 'CONFLICT', STILL_PROCESSING);
const isUniqueViolation = (e: unknown) => (e as { code?: string } | null)?.code === 'P2002';

/**
 * Runs before the existing route. Returns true when it answered the request itself (a replay); otherwise the
 * request goes on and its response is recorded. Throws 401 / 409 / 422 like any middleware.
 */
export async function idempotentSubmit(req: Request, res: Response, scope: string): Promise<boolean> {
  const raw = req.header('Idempotency-Key');
  if (raw === undefined) return false;
  const parsed = idempotencyKey.safeParse(raw);
  if (!parsed.success || !parsed.data)
    throw new ValidationError([{ field: 'headers.Idempotency-Key', message: 'Idempotency-Key: 1–64 characters' }]);
  const key = parsed.data;
  await authenticate(req, res, () => undefined);
  const userId = req.auth!.userId;
  const hash = requestHash(req.body);
  const where = { userId_scope_key: { userId, scope, key } };

  const existing = await prisma.idempotencyRecord.findUnique({ where });
  let recordId: string;
  if (existing) {
    if (existing.status === 'DONE') {
      if (existing.requestHash !== hash) throw duplicateSubmission();
      res.status(existing.responseStatus ?? 200).json(existing.responseBody);
      return true;
    }
    if (Date.now() - existing.updatedAt.getTime() < PENDING_HOLD_MS) throw stillProcessing();
    // A stale PENDING row (the first attempt died): take it over, unless another request just did.
    const taken = await prisma.idempotencyRecord.updateMany({
      where: { id: existing.id, status: 'PENDING', updatedAt: existing.updatedAt },
      data: { requestHash: hash, createdAt: new Date() },
    });
    if (!taken.count) throw stillProcessing();
    recordId = existing.id;
  } else {
    await prisma.idempotencyRecord.deleteMany({ where: { userId, createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } } });
    try {
      recordId = (await prisma.idempotencyRecord.create({ data: { userId, scope, key, requestHash: hash }, select: { id: true } })).id;
    } catch (e) {
      if (isUniqueViolation(e)) throw stillProcessing();
      throw e;
    }
  }

  // Record the outcome before the response leaves, so a retry right after it sees DONE (or no row).
  const send = res.json.bind(res);
  res.json = ((body: unknown) => {
    const ok = res.statusCode >= 200 && res.statusCode < 300;
    const write = ok
      ? prisma.idempotencyRecord.update({
          where: { id: recordId },
          data: { status: 'DONE', responseStatus: res.statusCode, responseBody: body as Prisma.InputJsonValue },
        })
      : prisma.idempotencyRecord.deleteMany({ where: { id: recordId } });
    void write.catch((err: unknown) => logger.error({ err, scope, key }, 'Idempotency record update failed')).finally(() => send(body));
    return res;
  }) as Response['json'];
  return false;
}
