import { createHmac, randomInt, randomUUID } from 'node:crypto';
import type { AppClient, OtpPurpose, OtpRequest, Prisma } from '@prisma/client';
import { rateLimit } from 'express-rate-limit';
import { env, isProduction, isTest } from '../../config/env';
import { prisma } from '../../database/prisma';
import { AppError, TooManyRequestsError, type ErrorDetail } from '../../shared/errors/AppError';
import { safeEqual } from '../../utils/crypto';
import { getSetting } from '../settings/settings.service';
import { getOtpSender } from './app-auth.sms';

/**
 * OTP engine shared by app login (A1–A3), mobile change (F2.8/F2.9) and account deletion (F2.19/F2.20).
 * Scope = (app, purpose, mobile) for LOGIN and (app, purpose, userId) otherwise; only the latest row of a scope can
 * be verified. The OTP is stored as HMAC-SHA256(JWT_ACCESS_SECRET, "<id>:<otp>") and never in clear text.
 */

export interface OtpSent {
  otpRequestId: string;
  otpLength: number;
  expiresInSec: number;
  resendAfterSec: number;
  devOtp?: string;
}

export interface OtpScope {
  app: AppClient;
  purpose: OtpPurpose;
  /** LOGIN scope key. */
  mobile?: string;
  /** MOBILE_CHANGE / ACCOUNT_DELETE scope key. */
  userId?: string;
}

/** An AppError that also carries the Retry-After value (seconds) for the response header. */
export class OtpError extends AppError {
  constructor(
    statusCode: number,
    code: string,
    message: string,
    details: ErrorDetail[] = [],
    public readonly retryAfterSec?: number,
  ) {
    super(statusCode, code, message, details);
  }
}

export const OTP_EXPIRED = 'OTP expired. Please resend.';

/** Every OTP error is built here, so a later envelope change touches one place. */
export const otpErrors = {
  expired: (field = 'body.otp') => new OtpError(422, 'VALIDATION_ERROR', OTP_EXPIRED, [{ field, message: OTP_EXPIRED }]),
  wrong: (attemptsLeft: number) => {
    const message = `Incorrect OTP. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left.`;
    return new OtpError(422, 'VALIDATION_ERROR', message, [
      { field: 'body.otp', message },
      { field: 'attemptsLeft', message: String(attemptsLeft) },
    ]);
  },
  blocked: (retryAfterSec: number) =>
    new OtpError(
      429,
      'OTP_BLOCKED',
      `Too many attempts. Please try again after ${Math.max(1, Math.ceil(retryAfterSec / 60))} minutes.`,
      [{ field: 'retryAfterSec', message: String(retryAfterSec) }],
      retryAfterSec,
    ),
  cooldown: (retryAfterSec: number) =>
    new OtpError(
      409,
      'CONFLICT',
      `Please wait ${retryAfterSec} seconds before requesting a new OTP.`,
      [{ field: 'retryAfterSec', message: String(retryAfterSec) }],
      retryAfterSec,
    ),
  sendFailed: () => new OtpError(503, 'THIRD_PARTY_ERROR', 'Unable to send OTP right now. Please try again.'),
};

/** Per-IP limiter for the OTP routes (per route, never router-level). Not authRateLimiter: carriers use CGNAT. */
export const otpIpLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MINUTES * 60 * 1000,
  limit: env.OTP_IP_RATE_LIMIT_MAX,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: () => isTest,
  handler: (_req, _res, next) => next(new TooManyRequestsError('Too many OTP requests from this network, please try again later')),
});

async function otpSettings() {
  const [length, validityMinutes, maxWrong, blockMinutes, resendWait, maxResends, windowMinutes] = await Promise.all([
    getSetting<number>('otp.length'),
    getSetting<number>('otp.validityMinutes'),
    getSetting<number>('otp.maxWrongAttempts'),
    getSetting<number>('otp.blockMinutes'),
    getSetting<number>('otp.resendWaitSeconds'),
    getSetting<number>('otp.maxResends'),
    getSetting<number>('otp.resendWindowMinutes'),
  ]);
  return { length, validityMinutes, maxWrong, blockMinutes, resendWait, maxResends, windowMinutes };
}

const hashOf = (id: string, otp: string) => createHmac('sha256', env.JWT_ACCESS_SECRET).update(`${id}:${otp}`).digest('hex');

function scopeWhere(s: OtpScope): Prisma.OtpRequestWhereInput {
  return { app: s.app, purpose: s.purpose, ...(s.purpose === 'LOGIN' ? { mobile: s.mobile } : { userId: s.userId }) };
}
const latestOf = (s: OtpScope, db: Prisma.TransactionClient | typeof prisma = prisma) =>
  db.otpRequest.findFirst({ where: scopeWhere(s), orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });

/** Seconds the scope stays blocked, or 0. */
async function blockedFor(s: OtpScope, now: Date, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const row = await db.otpRequest.findFirst({
    where: { ...scopeWhere(s), blockedUntil: { gt: now } },
    orderBy: { blockedUntil: 'desc' },
    select: { blockedUntil: true },
  });
  return row ? Math.ceil((row.blockedUntil!.getTime() - now.getTime()) / 1000) : 0;
}

const usable = (r: OtpRequest, now: Date) => !r.consumedAt && r.expiresAt > now && !(r.blockedUntil && r.blockedUntil > now);
const echo = (otp: string) => (env.OTP_DEV_ECHO && !isProduction ? { devOtp: otp } : {});

export interface StartOtpInput {
  scope: OtpScope;
  /** Where the SMS goes (the new number for MOBILE_CHANGE). */
  mobile: string;
  countryCode?: string;
  /** Account checks (403 / 409), run after the block check. */
  check?: () => Promise<void>;
  /** Within the cooldown: true = return the same request again (A1, F2.8, F2.19); false = 409 (A2). */
  reuseWithinCooldown: boolean;
  isResend?: boolean;
  deviceId?: string | null;
  ipAddress?: string | null;
  language?: string | null;
}

/** Sends a new OTP for a scope (block check → account check → cooldown → window limit → create → send). */
export async function startOtp(input: StartOtpInput): Promise<OtpSent> {
  const cfg = await otpSettings();
  const s = input.scope;
  const now = new Date();
  const blocked = await blockedFor(s, now);
  if (blocked) throw otpErrors.blocked(blocked);
  if (input.check) await input.check();

  const otp = String(randomInt(0, 10 ** cfg.length)).padStart(cfg.length, '0');
  const id = randomUUID();
  const outcome = await prisma.$transaction(async (tx) => {
    // One sender per scope at a time (double taps): the checks and the insert are serialised.
    const key = `otp:${s.app}:${s.purpose}:${s.purpose === 'LOGIN' ? s.mobile : s.userId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}::text))`;
    const t = new Date();
    const blockedNow = await blockedFor(s, t, tx);
    if (blockedNow) return { error: otpErrors.blocked(blockedNow) };
    const latest = await latestOf(s, tx);
    if (latest && usable(latest, t)) {
      const waitSec = Math.ceil((latest.createdAt.getTime() + cfg.resendWait * 1000 - t.getTime()) / 1000);
      if (waitSec > 0) {
        if (input.reuseWithinCooldown && latest.mobile === input.mobile)
          return {
            reused: {
              otpRequestId: latest.id,
              otpLength: cfg.length,
              expiresInSec: Math.max(0, Math.ceil((latest.expiresAt.getTime() - t.getTime()) / 1000)),
              resendAfterSec: waitSec,
            } satisfies OtpSent,
          };
        return { error: otpErrors.cooldown(waitSec) };
      }
    }
    const last = await tx.otpRequest.findFirst({
      where: { ...scopeWhere(s), blockedUntil: { not: null } },
      orderBy: { blockedUntil: 'desc' },
      select: { blockedUntil: true },
    });
    const windowStart = new Date(Math.max(t.getTime() - cfg.windowMinutes * 60_000, last?.blockedUntil?.getTime() ?? 0));
    const sent = await tx.otpRequest.count({ where: { ...scopeWhere(s), createdAt: { gt: windowStart } } });
    if (sent + 1 > 1 + cfg.maxResends) {
      if (latest)
        await tx.otpRequest.update({ where: { id: latest.id }, data: { blockedUntil: new Date(t.getTime() + cfg.blockMinutes * 60_000) } });
      return { error: otpErrors.blocked(cfg.blockMinutes * 60) };
    }
    await tx.otpRequest.create({
      data: {
        id,
        app: s.app,
        purpose: s.purpose,
        countryCode: input.countryCode ?? '+91',
        mobile: input.mobile,
        userId: s.userId ?? null,
        otpHash: hashOf(id, otp),
        isResend: !!input.isResend,
        expiresAt: new Date(t.getTime() + cfg.validityMinutes * 60_000),
        deviceId: input.deviceId ?? null,
        ipAddress: input.ipAddress ?? null,
      },
    });
    return {};
  });
  if ('error' in outcome && outcome.error) throw outcome.error;
  if ('reused' in outcome && outcome.reused) return outcome.reused;

  try {
    await getOtpSender().send({
      app: s.app,
      purpose: s.purpose,
      countryCode: input.countryCode ?? '+91',
      mobile: input.mobile,
      otp,
      validityMinutes: cfg.validityMinutes,
      language: input.language ?? null,
    });
  } catch {
    await prisma.otpRequest.delete({ where: { id } }).catch(() => undefined);
    throw otpErrors.sendFailed();
  }
  return { otpRequestId: id, otpLength: cfg.length, expiresInSec: cfg.validityMinutes * 60, resendAfterSec: cfg.resendWait, ...echo(otp) };
}

/**
 * Checks an OTP without consuming it: unknown / other scope / not the latest / consumed / expired → 422 "OTP expired";
 * blocked → 429; wrong → wrongAttempts++ (429 when it reaches otp.maxWrongAttempts, else 422 with attemptsLeft).
 * Consume it with consumeOtp inside the transaction that acts on it.
 */
export async function checkOtp(id: string, scope: OtpScope, otp: string, expiredField = 'body.otp'): Promise<OtpRequest> {
  const now = new Date();
  const row = await prisma.otpRequest.findUnique({ where: { id } });
  const inScope =
    row &&
    row.app === scope.app &&
    row.purpose === scope.purpose &&
    (scope.purpose === 'LOGIN' ? row.mobile === scope.mobile : row.userId === scope.userId);
  if (!row || !inScope) throw otpErrors.expired(expiredField);
  const latest = await latestOf(scope);
  if (latest?.id !== row.id || row.consumedAt || row.expiresAt <= now) throw otpErrors.expired(expiredField);
  const blocked = await blockedFor(scope, now);
  if (blocked) throw otpErrors.blocked(blocked);

  if (safeEqual(row.otpHash, hashOf(row.id, otp))) return row;

  const cfg = await otpSettings();
  const bumped = await prisma.otpRequest.updateMany({
    where: { id: row.id, wrongAttempts: { lt: cfg.maxWrong } },
    data: { wrongAttempts: { increment: 1 } },
  });
  const after = await prisma.otpRequest.findUniqueOrThrow({ where: { id: row.id }, select: { wrongAttempts: true } });
  if (!bumped.count || after.wrongAttempts >= cfg.maxWrong) {
    const until = new Date(now.getTime() + cfg.blockMinutes * 60_000);
    await prisma.otpRequest.update({ where: { id: row.id }, data: { blockedUntil: until } });
    throw otpErrors.blocked(cfg.blockMinutes * 60);
  }
  throw otpErrors.wrong(cfg.maxWrong - after.wrongAttempts);
}

/** Single use: consumes the checked OTP inside the caller's transaction (422 "OTP expired" when already used). */
export async function consumeOtp(tx: Prisma.TransactionClient, id: string, expiredField = 'body.otp') {
  const r = await tx.otpRequest.updateMany({ where: { id, consumedAt: null }, data: { consumedAt: new Date() } });
  if (!r.count) throw otpErrors.expired(expiredField);
}
