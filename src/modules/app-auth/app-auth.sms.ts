import type { AppClient, OtpPurpose } from '@prisma/client';
import { env, isProduction } from '../../config/env';
import { logger } from '../../utils/logger';

/**
 * OTP SMS delivery (Farmer App API A1–A3, F2.8, F2.19). The SMS text is fixed here (not a notification template).
 * SMS_DRIVER=log (default) only logs; the OTP itself is logged only outside production. SMS_DRIVER=http posts JSON
 * to SMS_HTTP_URL (a generic stub until SCT supplies the provider and DLT template). Tests swap the sender with
 * setOtpSender to capture OTPs.
 */
export interface OtpMessage {
  app: AppClient;
  purpose: OtpPurpose;
  countryCode: string;
  mobile: string;
  otp: string;
  validityMinutes: number;
  language: string | null;
}
export interface OtpSender {
  send(m: OtpMessage): Promise<void>;
}

export const otpSmsText = (otp: string, minutes: number) =>
  `${otp} is your SCT Vedic OTP. It is valid for ${minutes} minutes. Do not share it with anyone.`;
const masked = (mobile: string) => `${mobile.slice(0, 2)}XXXXXX${mobile.slice(8)}`;

export const logOtpSender: OtpSender = {
  async send(m) {
    logger.info({ mobile: masked(m.mobile), app: m.app, purpose: m.purpose, ...(isProduction ? {} : { otp: m.otp }) }, 'OTP (simulated)');
  },
};

export const httpOtpSender: OtpSender = {
  async send(m) {
    const res = await fetch(env.SMS_HTTP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env.SMS_HTTP_API_KEY ? { Authorization: `Bearer ${env.SMS_HTTP_API_KEY}` } : {}),
      },
      body: JSON.stringify({
        to: `${m.countryCode}${m.mobile}`,
        message: otpSmsText(m.otp, m.validityMinutes),
        senderId: env.SMS_SENDER_ID,
        templateId: env.SMS_TEMPLATE_ID,
      }),
      signal: AbortSignal.timeout(env.SMS_HTTP_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`SMS provider answered ${res.status}`);
  },
};

let sender: OtpSender | null = null;
let warned = false;

export function getOtpSender(): OtpSender {
  if (sender) return sender;
  if (isProduction && env.SMS_DRIVER === 'log' && !warned) {
    warned = true;
    logger.warn('SMS provider not configured: OTPs are not delivered');
  }
  return env.SMS_DRIVER === 'http' ? httpOtpSender : logOtpSender;
}

/** Replaces the sender (tests capture OTPs this way). */
export function setOtpSender(s: OtpSender | null): void {
  sender = s;
}
