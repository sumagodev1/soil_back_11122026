import 'dotenv/config';
import { z } from 'zod';

/**
 * All environment variables are validated once at startup.
 * The app refuses to boot with a missing or malformed value instead of failing later at runtime.
 */
const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(5000),
    API_PREFIX: z.string().startsWith('/').default('/api/v1'),
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:5173')
      .transform((v) =>
        v
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      ),
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    /** Serve the OpenAPI document at {API_PREFIX}/openapi.json. Default: on, except in production. */
    API_DOCS_ENABLED: z.enum(['true', 'false']).optional(),

    DATABASE_URL: z.string().url(),

    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    JWT_ACCESS_EXPIRES_IN: z
      .string()
      .regex(/^\d+[smhd]$/, 'Use a duration like 900s, 15m, 1h')
      .default('15m'),
    JWT_ISSUER: z.string().default('rbac-api'),
    JWT_AUDIENCE: z.string().default('rbac-client'),
    REFRESH_COOKIE_NAME: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .default('rbac_rt'),

    /** Base URL of the frontend - used to build password-reset links. */
    FRONTEND_URL: z.string().url().default('http://localhost:5173'),

    // Mail. When SMTP_HOST is empty (development), e-mails are written to the log instead of being sent.
    SMTP_HOST: z.string().optional().default(''),
    SMTP_PORT: z.coerce.number().int().positive().default(587),
    SMTP_SECURE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    SMTP_USER: z.string().optional().default(''),
    SMTP_PASS: z.string().optional().default(''),
    MAIL_FROM: z.string().default('RBAC System <no-reply@example.com>'),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(7),
    PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().positive().default(30),
    BCRYPT_SALT_ROUNDS: z.coerce.number().int().min(10).max(15).default(12),

    MAX_FAILED_LOGIN_ATTEMPTS: z.coerce.number().int().positive().default(5),
    ACCOUNT_LOCK_MINUTES: z.coerce.number().int().positive().default(15),

    RATE_LIMIT_WINDOW_MINUTES: z.coerce.number().int().positive().default(15),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(1000),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),

    // Zoom (step 16): Server-to-Server OAuth app + Meeting SDK app. When any is empty, meetings are simulated
    // (join links never open a real meeting) and the Admin Panel shows a "Zoom not configured" banner.
    ZOOM_ACCOUNT_ID: z.string().optional().default(''),
    ZOOM_CLIENT_ID: z.string().optional().default(''),
    ZOOM_CLIENT_SECRET: z.string().optional().default(''),
    ZOOM_SDK_KEY: z.string().optional().default(''),
    ZOOM_SDK_SECRET: z.string().optional().default(''),

    // Farmer App API: OTP login / SMS (A1–A3). SMS_DRIVER=log only logs (the OTP itself only outside production).
    SMS_DRIVER: z.enum(['log', 'http']).optional().default('log'),
    SMS_HTTP_URL: z
      .union([z.literal(''), z.string().url()])
      .optional()
      .default(''),
    SMS_HTTP_API_KEY: z.string().optional().default(''),
    SMS_SENDER_ID: z.string().optional().default(''),
    SMS_TEMPLATE_ID: z.string().optional().default(''),
    SMS_HTTP_TIMEOUT_MS: z.coerce.number().int().positive().optional().default(5000),
    /** Adds devOtp to OTP responses. Ignored when NODE_ENV=production. */
    OTP_DEV_ECHO: z
      .enum(['true', 'false'])
      .optional()
      .default('false')
      .transform((v) => v === 'true'),
    OTP_IP_RATE_LIMIT_MAX: z.coerce.number().int().positive().optional().default(60),
    /** Mobile-app refresh-token lifetime (sliding). Admin web sessions keep REFRESH_TOKEN_TTL_DAYS. */
    APP_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().optional().default(90),

    // Farmer App API: reverse geocoding (C13). Empty = simulated (nearest village in the location master).
    GEOCODE_PROVIDER: z.enum(['', 'google']).optional().default(''),
    GEOCODE_API_KEY: z.string().optional().default(''),
    GEOCODE_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).optional().default(5000),

    // Farmer App API: weather (F4.1 / F4.2). Empty provider or key = SIMULATED (deterministic, not real data).
    WEATHER_PROVIDER: z.enum(['', 'simulated', 'openweather']).optional().default(''),
    WEATHER_API_KEY: z.string().optional().default(''),
    WEATHER_API_URL: z
      .union([z.literal(''), z.string().url()])
      .optional()
      .default('https://api.openweathermap.org'),
    WEATHER_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).optional().default(5000),

    // Farmer App API: public base for share links (F7.2 / F7.4 / F7.10 / F7.14). Empty = no share links.
    APP_SHARE_BASE_URL: z
      .union([z.literal(''), z.string().url()])
      .optional()
      .default(''),

    // Farmer App API §6.1: push via FCM HTTP v1 (service account). Push is sent only when all three are set;
    // otherwise pushes are only logged (in-app notifications are always stored). Never used in tests.
    FCM_PROJECT_ID: z.string().optional().default(''),
    FCM_CLIENT_EMAIL: z.string().optional().default(''),
    /** PEM private key of the service account; "\n" escapes are turned into new lines. */
    FCM_PRIVATE_KEY: z.string().optional().default(''),
    FCM_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).optional().default(10000),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV === 'production' && !cfg.SMTP_HOST) {
      ctx.addIssue({ code: 'custom', path: ['SMTP_HOST'], message: 'SMTP_HOST is required in production' });
    }
    if (cfg.SMS_DRIVER === 'http' && !cfg.SMS_HTTP_URL) {
      ctx.addIssue({ code: 'custom', path: ['SMS_HTTP_URL'], message: 'SMS_HTTP_URL is required when SMS_DRIVER=http' });
    }
  });

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Logger is not available yet (it depends on env), so use console here.
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = parsed.data;
export const isProduction = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
export const apiDocsEnabled = env.API_DOCS_ENABLED ? env.API_DOCS_ENABLED === 'true' : !isProduction;
