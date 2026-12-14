import { Router, type NextFunction, type Request, type Response } from 'express';
import { authenticate, requireAuth } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { loadAccess } from '../../shared/access';
import { ValidationError } from '../../shared/errors/AppError';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { idempotencyKey } from '../commerce/commerce.validator';
import { farmerGuard, meOf } from '../farmer-app/farmer-app.guard';
import { farmerUser } from './app-auth.accounts';
import { OtpError, otpIpLimiter } from './app-auth.otp';
import { appAuthService } from './app-auth.service';
import {
  acceptLanguageOf,
  appLogoutSchema,
  appTypeOf,
  appVersionOf,
  deleteAccountSchema,
  deviceIdOf,
  deviceTokenSchema,
  distributorsQuery,
  mobileChangeRequestSchema,
  mobileChangeVerifySchema,
  officersQuery,
  otpRequestSchema,
  otpResendSchema,
  otpVerifySchema,
  platformOf,
  refreshSchema,
  REGISTER_MESSAGE,
  registerSchema,
  requireDeviceId,
  validateWithMessage,
  type AppLogoutInput,
  type DeleteAccountInput,
  type DeviceTokenInput,
  type DistributorsQuery,
  type MobileChangeRequestInput,
  type MobileChangeVerifyInput,
  type OfficersQuery,
  type OtpRequestInput,
  type OtpResendInput,
  type OtpVerifyInput,
  type RefreshInput,
} from './app-auth.validator';
import { farmerAccountService } from './account.service';
import { registrationService } from './registration.service';

/**
 * Farmer App API: OTP auth & account (contract "auth": A1–A6, F1.1–F1.3, F2.8–F2.9, F2.19–F2.20).
 * Per-route middleware only (never a router-level authenticate / limiter), except `appAuthRouter.use('/logout', …)`.
 * Mounted in src/routes.ts:
 *  - appAuthRouter       at /auth   (BEFORE authRouter): /otp/request, /otp/resend, /otp/verify, /token/refresh, /app/logout
 *  - appDeviceRouter     at /common (BEFORE commonAppRouter): PUT /device-token
 *  - farmerAccountRouter at /farmer (BEFORE farmerAppRouter, so F1.x work without a farmer profile): /registration/officers,
 *    /registration/distributors, /register, /profile/mobile/request-otp, /profile/mobile/verify,
 *    /account/delete/request-otp, DELETE /account
 */
export const appAuthRouter = Router();
export const appDeviceRouter = Router();
export const farmerAccountRouter = Router();

/** X-App-Type (A1–A3) checked before the body. */
function appType(req: Request, res: Response, next: NextFunction) {
  res.locals.appType = appTypeOf(req);
  next();
}

/** Adds the Retry-After header to OTP errors that carry a wait (429 OTP_BLOCKED, 409 resend wait). */
const withRetryAfter = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof OtpError && err.retryAfterSec) res.set('Retry-After', String(err.retryAfterSec));
    throw err;
  }
};

const bearerOf = (req: Request) => req.header('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null;

// ── A1–A5 (public) ──────────────────────────────────────────────────────────
appAuthRouter.post(
  '/otp/request',
  otpIpLimiter,
  appType,
  validate({ body: otpRequestSchema }),
  withRetryAfter(async (req, res) => {
    const data = await appAuthService.requestOtp(res.locals.appType, req.body as OtpRequestInput, {
      deviceId: deviceIdOf(req),
      client: getClientInfo(req),
    });
    sendSuccess(res, data, { message: 'OTP sent.' });
  }),
);

appAuthRouter.post(
  '/otp/resend',
  otpIpLimiter,
  appType,
  validate({ body: otpResendSchema }),
  withRetryAfter(async (req, res) => {
    const data = await appAuthService.resendOtp(res.locals.appType, req.body as OtpResendInput, {
      deviceId: deviceIdOf(req),
      client: getClientInfo(req),
    });
    sendSuccess(res, data, { message: 'OTP sent.' });
  }),
);

appAuthRouter.post(
  '/otp/verify',
  otpIpLimiter,
  appType,
  validate({ body: otpVerifySchema }),
  withRetryAfter(async (req, res) => {
    const body = req.body as OtpVerifyInput;
    const device = { deviceId: requireDeviceId(req, body.deviceId), platform: platformOf(req), appVersion: appVersionOf(req) };
    const data = await appAuthService.verifyOtp(res.locals.appType, body, device, getClientInfo(req));
    sendSuccess(res, data, { message: 'Login successful.' });
  }),
);

appAuthRouter.post('/token/refresh', validate({ body: refreshSchema }), async (req: Request, res: Response) => {
  const data = await appAuthService.refresh(
    (req.body as RefreshInput).refreshToken,
    { platform: platformOf(req), appVersion: appVersionOf(req) },
    getClientInfo(req),
  );
  sendSuccess(res, data);
});

async function appLogout(req: Request, res: Response) {
  const body = req.body as AppLogoutInput;
  await appAuthService.logout({ ...body, deviceId: deviceIdOf(req, body.deviceId) ?? undefined }, bearerOf(req), getClientInfo(req));
  sendSuccess(res, null, { message: 'Logged out successfully.' });
}
appAuthRouter.post('/app/logout', validate({ body: appLogoutSchema }), appLogout);

/**
 * Doc path POST /auth/logout (A5): a JSON body with refreshToken is a mobile-app logout; anything else falls
 * through to the admin cookie logout (authRouter) unchanged.
 */
async function appLogoutCompat(req: Request, res: Response, next: NextFunction) {
  if (req.method !== 'POST' || typeof req.body?.refreshToken !== 'string') return next();
  await new Promise<void>((resolve, reject) =>
    validate({ body: appLogoutSchema })(req, res, (err?: unknown) => (err ? reject(err) : resolve())),
  );
  await appLogout(req, res);
}
appAuthRouter.use('/logout', appLogoutCompat);

// ── A6 ──────────────────────────────────────────────────────────────────────
appDeviceRouter.put('/device-token', authenticate, validate({ body: deviceTokenSchema }), async (req: Request, res: Response) => {
  const body = req.body as DeviceTokenInput;
  const deviceId = deviceIdOf(req, body.deviceId);
  if (!deviceId) throw new ValidationError([{ field: 'body.deviceId', message: 'Send deviceId or the X-Device-Id header' }]);
  const data = await appAuthService.saveDeviceToken(requireAuth(req), { ...body, deviceId });
  sendSuccess(res, data);
});

// ── F1.1–F1.3: registration (FARMER role, profile not required) ─────────────
farmerAccountRouter.get(
  '/registration/officers',
  ...farmerUser,
  validate({ query: officersQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await registrationService.officers(req.validatedQuery as OfficersQuery);
    sendSuccess(res, items, { meta });
  },
);

farmerAccountRouter.get(
  '/registration/distributors',
  ...farmerUser,
  validate({ query: distributorsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await registrationService.distributors(req.validatedQuery as DistributorsQuery);
    sendSuccess(res, items, { meta });
  },
);

function idempotencyHeader(req: Request, _res: Response, next: NextFunction) {
  const r = idempotencyKey.safeParse(req.header('Idempotency-Key') ?? undefined);
  if (!r.success)
    throw new ValidationError([{ field: 'headers.Idempotency-Key', message: 'Idempotency-Key: 1–64 characters' }], REGISTER_MESSAGE);
  next();
}

farmerAccountRouter.post(
  '/register',
  ...farmerUser,
  idempotencyHeader,
  validateWithMessage({ body: registerSchema }, REGISTER_MESSAGE),
  async (req: Request, res: Response) => {
    const data = await registrationService.register(await loadAccess(req), req.body, {
      acceptLanguage: acceptLanguageOf(req),
      client: getClientInfo(req),
    });
    sendSuccess(res, data, { statusCode: 201, message: 'Registration completed.' });
  },
);

// ── F2.8 / F2.9: change mobile ──────────────────────────────────────────────
farmerAccountRouter.post(
  '/profile/mobile/request-otp',
  otpIpLimiter,
  ...farmerGuard,
  validate({ body: mobileChangeRequestSchema }),
  withRetryAfter(async (req, res) => {
    const data = await farmerAccountService.requestMobileChange(meOf(res), req.body as MobileChangeRequestInput, getClientInfo(req));
    sendSuccess(res, data, { message: 'OTP sent.' });
  }),
);

farmerAccountRouter.post(
  '/profile/mobile/verify',
  ...farmerGuard,
  validate({ body: mobileChangeVerifySchema }),
  withRetryAfter(async (req, res) => {
    const data = await farmerAccountService.verifyMobileChange(
      meOf(res),
      req.body as MobileChangeVerifyInput,
      requireAuth(req).sessionId,
      getClientInfo(req),
    );
    sendSuccess(res, data, { message: 'Mobile number updated.' });
  }),
);

// ── F2.19 / F2.20: delete account ───────────────────────────────────────────
farmerAccountRouter.post(
  '/account/delete/request-otp',
  otpIpLimiter,
  ...farmerGuard,
  withRetryAfter(async (req, res) => {
    const data = await farmerAccountService.requestDeletion(meOf(res), getClientInfo(req));
    sendSuccess(res, data, { message: 'OTP sent.' });
  }),
);

farmerAccountRouter.delete(
  '/account',
  ...farmerGuard,
  validate({ body: deleteAccountSchema }),
  withRetryAfter(async (req, res) => {
    const data = await farmerAccountService.deleteAccount(meOf(res), req.body as DeleteAccountInput, getClientInfo(req));
    sendSuccess(res, data, { message: 'Your account deletion request has been submitted.' });
  }),
);
