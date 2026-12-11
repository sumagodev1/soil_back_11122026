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
  })
  .superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV === 'production' && !cfg.SMTP_HOST) {
      ctx.addIssue({ code: 'custom', path: ['SMTP_HOST'], message: 'SMTP_HOST is required in production' });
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
