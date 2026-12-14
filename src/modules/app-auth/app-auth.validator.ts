import type { AppClient } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { validate, type RequestSchemas } from '../../middleware/validate';
import { ValidationError } from '../../shared/errors/AppError';

/**
 * Farmer App API "auth" group: request schemas (A1–A6, F1.1–F1.3, F2.8–F2.9, F2.19–F2.20) and the §1.3 header
 * parsers. Header parsers live here (not in the routes file) because the docs test reads `x.get('…'` calls in
 * *.routes.ts as route declarations.
 */

export const MOBILE_MESSAGE = 'Enter a valid 10-digit mobile number.';
/** Same rule as profiles.shared mobileSchema (+91 / 0 prefix, then 6–9 and 9 digits), with the app's message. */
export const appMobile = z
  .string({ error: MOBILE_MESSAGE })
  .trim()
  .transform((v) => v.replace(/^(\+91|0)/, '').replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, MOBILE_MESSAGE));

const countryCode = z.string().trim().max(5, 'This country code is not supported.').default('+91');
const otpCode = z
  .string({ error: 'Enter the OTP' })
  .trim()
  .regex(/^\d{4,8}$/, 'Enter the OTP');
const otpRequestId = z.uuid('OTP expired. Please resend.');
const deviceIdField = z.string().trim().min(1).max(100);
export const APP_LANGUAGES = ['mr', 'hi', 'en'] as const;
export type AppLanguage = (typeof APP_LANGUAGES)[number];

// ── A1–A5 ───────────────────────────────────────────────────────────────────
export const otpRequestSchema = z.strictObject({ countryCode, mobile: appMobile });
export const otpResendSchema = z.strictObject({ otpRequestId, countryCode, mobile: appMobile });
export const otpVerifySchema = z.strictObject({
  otpRequestId,
  mobile: appMobile,
  otp: otpCode,
  fcmToken: z.string().trim().min(1).max(512).nullable().optional(),
  language: z.enum(APP_LANGUAGES).nullable().optional(),
  deviceId: deviceIdField.optional(),
});
export const refreshSchema = z.object({ refreshToken: z.string({ error: 'Send the refresh token' }).min(1).max(200) });
export const appLogoutSchema = z.object({
  refreshToken: z.string({ error: 'Send the refresh token' }).min(1).max(200),
  deviceId: deviceIdField.optional(),
});

// ── A6 ──────────────────────────────────────────────────────────────────────
export const deviceTokenSchema = z.strictObject({
  fcmToken: z.string().trim().min(1).max(512),
  platform: z.enum(['android', 'ios']),
  deviceId: deviceIdField.optional(),
  appVersion: z.string().trim().max(20).optional(),
});

// ── F1.1 / F1.2 ─────────────────────────────────────────────────────────────
const listPart = {
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
export const officersQuery = z.object({ districtId: z.uuid('Choose a District from the list'), ...listPart });
export const distributorsQuery = z.object({
  talukaId: z.uuid('Choose a Taluka from the list'),
  villageId: z.uuid('Choose a Village from the list').optional(),
  ...listPart,
});

// ── F1.3 ────────────────────────────────────────────────────────────────────
export const REGISTER_MESSAGE = 'Please correct the highlighted fields.';
export const FARM_PIN_MESSAGE = 'Please select the farm location on the map.';
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const nullableUuid = (message: string) => z.uuid(message).nullable().optional();

export const registerSchema = z.strictObject({
  farmerName: z
    .string({ error: 'Name must be 3–60 characters.' })
    .trim()
    .transform((v) => v.replace(/\s+/g, ' '))
    .pipe(
      z
        .string()
        .min(3, 'Name must be 3–60 characters.')
        .max(60, 'Name must be 3–60 characters.')
        .regex(/^[A-Za-zऀ-ॿ ]+$/, 'Use letters and spaces only.'),
    ),
  dateOfBirth: z
    .string({ error: 'Enter your date of birth' })
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter your date of birth')
    .refine((v) => {
      const d = new Date(`${v}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    }, 'Enter a real date'),
  isWhatsappNumber: z.boolean().default(false),
  photoFileKey: z.string().trim().min(1).max(200).nullable().optional(),
  countryId: z.literal('IN', { error: 'Choose a country from the list' }),
  stateId: z.uuid('Choose a State from the list'),
  districtId: z.uuid('Choose a District in the selected State'),
  talukaId: z.uuid('Choose a Taluka in the selected District'),
  villageId: nullableUuid('Choose a Village in the selected Taluka'),
  otherVillageName: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') || null : v),
    z.string().min(2, 'Village name must be 2–60 characters.').max(60, 'Village name must be 2–60 characters.').nullable().optional(),
  ),
  addressLandmark: z
    .string()
    .trim()
    .max(200)
    .transform((v) => v || null)
    .nullable()
    .optional(),
  farmLocation: z.object(
    {
      latitude: z.number({ error: FARM_PIN_MESSAGE }).transform(round6),
      longitude: z.number({ error: FARM_PIN_MESSAGE }).transform(round6),
      address: z
        .string()
        .trim()
        .max(300)
        .transform((v) => v || null)
        .nullable()
        .optional(),
    },
    { error: FARM_PIN_MESSAGE },
  ),
  officerId: nullableUuid('This Officer is not available for the selected District.'),
  distributorId: nullableUuid('This Distributor is not available for the selected Taluka.'),
  consentAccepted: z.literal(true, { error: 'Please accept the Terms & Conditions and Privacy Policy.' }),
});

// ── F2.8 / F2.9 / F2.20 ─────────────────────────────────────────────────────
export const mobileChangeRequestSchema = z.strictObject({ newMobile: appMobile });
export const mobileChangeVerifySchema = z.strictObject({
  otpRequestId,
  otp: otpCode,
  isWhatsappNumber: z.boolean({ error: 'Tell us whether this number is on WhatsApp' }),
});
export const deleteAccountSchema = z.strictObject({
  otpRequestId,
  otp: otpCode,
  reason: z
    .string()
    .trim()
    .max(500)
    .transform((v) => v || null)
    .nullable()
    .optional(),
});

export type OtpRequestInput = z.infer<typeof otpRequestSchema>;
export type OtpResendInput = z.infer<typeof otpResendSchema>;
export type OtpVerifyInput = z.infer<typeof otpVerifySchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type AppLogoutInput = z.infer<typeof appLogoutSchema>;
export type DeviceTokenInput = z.infer<typeof deviceTokenSchema>;
export type OfficersQuery = z.infer<typeof officersQuery>;
export type DistributorsQuery = z.infer<typeof distributorsQuery>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type MobileChangeRequestInput = z.infer<typeof mobileChangeRequestSchema>;
export type MobileChangeVerifyInput = z.infer<typeof mobileChangeVerifySchema>;
export type DeleteAccountInput = z.infer<typeof deleteAccountSchema>;

// ── Headers (doc §1.3) ──────────────────────────────────────────────────────
const APP_TYPES: Record<string, AppClient> = { farmer: 'FARMER', distributor: 'DISTRIBUTOR', officer: 'OFFICER' };

/** X-App-Type (required on A1–A3): 422 headers.x-app-type when missing or unknown. */
export function appTypeOf(req: Request): AppClient {
  const app = APP_TYPES[(req.header('x-app-type') ?? '').trim().toLowerCase()];
  if (!app) throw new ValidationError([{ field: 'headers.x-app-type', message: 'Send X-App-Type: farmer, distributor or officer' }]);
  return app;
}

/** X-Device-Id, unless the body sends deviceId (which wins). null when neither is usable. */
export function deviceIdOf(req: Request, bodyDeviceId?: string | null): string | null {
  if (bodyDeviceId) return bodyDeviceId;
  const h = (req.header('x-device-id') ?? '').trim();
  return h && h.length <= 100 ? h : null;
}

/** X-Device-Id required (A3): 422 headers.x-device-id. */
export function requireDeviceId(req: Request, bodyDeviceId?: string | null): string {
  const id = deviceIdOf(req, bodyDeviceId);
  if (!id) throw new ValidationError([{ field: 'headers.x-device-id', message: 'Send X-Device-Id (1–100 characters)' }]);
  return id;
}

/** X-Platform: android | ios; anything else is ignored (null). */
export function platformOf(req: Request): 'android' | 'ios' | null {
  const p = (req.header('x-platform') ?? '').trim().toLowerCase();
  return p === 'android' || p === 'ios' ? p : null;
}

/** X-App-Version (≤ 20 characters), else null. */
export function appVersionOf(req: Request): string | null {
  const v = (req.header('x-app-version') ?? '').trim();
  return v && v.length <= 20 ? v : null;
}

/** Accept-Language when it is one of the app languages (first tag only), else null. */
export function acceptLanguageOf(req: Request): AppLanguage | null {
  const l = (req.header('accept-language') ?? '').trim().slice(0, 2).toLowerCase();
  return (APP_LANGUAGES as readonly string[]).includes(l) ? (l as AppLanguage) : null;
}

/** validate() with a custom top-level 422 message (field details unchanged). */
export function validateWithMessage(schemas: RequestSchemas, message: string) {
  const run = validate(schemas);
  return (req: Request, res: Response, next: NextFunction) =>
    run(req, res, (err?: unknown) => next(err instanceof ValidationError ? new ValidationError(err.details, message) : err));
}
