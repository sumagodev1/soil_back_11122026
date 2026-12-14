import type { AppClient } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { ForbiddenError, ValidationError } from '../../shared/errors/AppError';
import { sha256 } from '../../utils/crypto';
import { verifyAccessToken } from '../../utils/jwt';
import type { ClientInfo } from '../../utils/requestContext';
import { authRepository } from '../auth/auth.repository';
import { getSetting } from '../settings/settings.service';
import { appLoginResolver } from './app-auth.accounts';
// Registers the Distributor app's login resolver (A1–A4 with X-App-Type: distributor).
import './app-auth.distributor';
// Registers the Officer app's login resolver (A1–A4 with X-App-Type: officer).
import './app-auth.officer';
import { checkOtp, consumeOtp, otpErrors, startOtp, type OtpSent } from './app-auth.otp';
import { issueAppSession, rotateAppSession, sessionData, type AppSessionData } from './app-auth.sessions';
import type { AppLogoutInput, OtpRequestInput, OtpResendInput, OtpVerifyInput } from './app-auth.validator';
import { deviceTokens } from './device-tokens.service';

/** Mobile-app OTP login, refresh and logout (Farmer / Distributor App API A1–A5). */

async function assertCountryCode(code: string) {
  if (code === '+91') return;
  const extra = (await getSetting<string>('app.extraCountryCodes'))
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  if (!extra.includes(code)) throw new ValidationError([{ field: 'body.countryCode', message: 'This country code is not supported.' }]);
}

export interface DeviceMeta {
  deviceId: string;
  platform: string | null;
  appVersion: string | null;
}

export const appAuthService = {
  /** A1: sends a login OTP (a repeat within the resend wait returns the same request). */
  async requestOtp(app: AppClient, input: OtpRequestInput, ctx: { deviceId: string | null; client: ClientInfo }): Promise<OtpSent> {
    await assertCountryCode(input.countryCode);
    const resolver = appLoginResolver(app);
    return startOtp({
      scope: { app, purpose: 'LOGIN', mobile: input.mobile },
      mobile: input.mobile,
      countryCode: input.countryCode,
      check: () => resolver.check(input.mobile),
      reuseWithinCooldown: true,
      deviceId: ctx.deviceId,
      ipAddress: ctx.client.ipAddress,
    });
  },

  /** A2: a new OTP for the same login (409 within the resend wait). The earlier request stops working. */
  async resendOtp(app: AppClient, input: OtpResendInput, ctx: { deviceId: string | null; client: ClientInfo }): Promise<OtpSent> {
    await assertCountryCode(input.countryCode);
    const resolver = appLoginResolver(app);
    const row = await prisma.otpRequest.findUnique({ where: { id: input.otpRequestId } });
    if (!row || row.purpose !== 'LOGIN' || row.app !== app || row.mobile !== input.mobile) throw otpErrors.expired('body.otpRequestId');
    return startOtp({
      scope: { app, purpose: 'LOGIN', mobile: input.mobile },
      mobile: input.mobile,
      countryCode: input.countryCode,
      check: () => resolver.check(input.mobile),
      reuseWithinCooldown: false,
      isResend: true,
      deviceId: ctx.deviceId,
      ipAddress: ctx.client.ipAddress,
    });
  },

  /** A3: verifies the OTP and signs the app in (a new mobile gets a user and goes to the registration form). */
  async verifyOtp(app: AppClient, input: OtpVerifyInput, device: DeviceMeta, client: ClientInfo): Promise<AppSessionData> {
    const resolver = appLoginResolver(app);
    const row = await checkOtp(input.otpRequestId, { app, purpose: 'LOGIN', mobile: input.mobile }, input.otp);
    await resolver.check(input.mobile);
    const { userId, tokens } = await prisma.$transaction(
      async (tx) => {
        await consumeOtp(tx, row.id);
        const { userId } = await resolver.login(tx, input.mobile, { language: input.language ?? null, client });
        const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, permVersion: true } });
        const session = await issueAppSession(tx, user, client, { app, ...device });
        await authRepository.markLoginSuccess(userId, tx);
        await auditService.log(
          {
            actorId: userId,
            action: AuditAction.AUTH_LOGIN,
            entityType: 'session',
            entityId: session.familyId,
            newValues: { app: app.toLowerCase(), channel: 'otp' },
            client,
          },
          tx,
        );
        if (input.fcmToken)
          await deviceTokens.upsert(tx, {
            app,
            deviceId: device.deviceId,
            userId,
            fcmToken: input.fcmToken,
            platform: device.platform ?? 'unknown',
            appVersion: device.appVersion,
            sessionFamilyId: session.familyId,
          });
        return { userId, tokens: session };
      },
      { timeout: 20_000 },
    );
    return sessionData(userId, app, tokens);
  },

  /** A4: rotates the app refresh token (90-day sliding lifetime). */
  async refresh(raw: string, meta: { platform: string | null; appVersion: string | null }, client: ClientInfo): Promise<AppSessionData> {
    const { userId, app, tokens } = await rotateAppSession(raw, client, meta);
    return sessionData(userId, app, tokens);
  },

  /**
   * A5: ends the app session of the refresh token (or, when that is unknown, of a valid Bearer token) and removes
   * the install's device token. Unknown or already-ended sessions change nothing; always succeeds.
   */
  async logout(input: AppLogoutInput, bearer: string | null, client: ClientInfo): Promise<void> {
    const stored = await authRepository.findRefreshTokenByHash(sha256(input.refreshToken));
    let familyId = stored?.familyId ?? null;
    let userId = stored?.userId ?? null;
    if (!familyId && bearer) {
      try {
        const payload = verifyAccessToken(bearer);
        familyId = payload.sid;
        userId = payload.sub;
      } catch {
        // an invalid or expired access token cannot name a session
      }
    }
    if (!familyId) return;
    const session = await prisma.appSession.findUnique({ where: { familyId } });
    if (!session || session.endedAt || session.userId !== userId) return;
    await prisma.$transaction(async (tx) => {
      await authRepository.revokeFamily(familyId, tx);
      await tx.appSession.update({ where: { familyId }, data: { endedAt: new Date(), endReason: 'LOGOUT' } });
      await deviceTokens.removeForDevice(tx, session.app, input.deviceId ?? session.deviceId, session.userId);
      await auditService.log(
        {
          actorId: session.userId,
          action: AuditAction.AUTH_LOGOUT,
          entityType: 'session',
          entityId: familyId,
          newValues: { app: session.app.toLowerCase() },
          client,
        },
        tx,
      );
    });
  },

  /** A6: saves the FCM token of the caller's app install (only from an app session). */
  async saveDeviceToken(
    auth: { userId: string; sessionId: string },
    input: { fcmToken: string; platform: string; deviceId: string; appVersion?: string | null },
  ) {
    const session = await prisma.appSession.findUnique({ where: { familyId: auth.sessionId } });
    if (!session || session.endedAt || session.userId !== auth.userId)
      throw new ForbiddenError('Device tokens can be saved only from the mobile apps.');
    await prisma.$transaction((tx) =>
      deviceTokens.upsert(tx, {
        app: session.app,
        deviceId: input.deviceId,
        userId: auth.userId,
        fcmToken: input.fcmToken,
        platform: input.platform,
        appVersion: input.appVersion ?? null,
        sessionFamilyId: session.familyId,
      }),
    );
    return { registered: true as const };
  },
};
