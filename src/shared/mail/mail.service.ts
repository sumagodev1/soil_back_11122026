import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../../config/env';
import { logger } from '../../utils/logger';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (!env.SMTP_HOST) return null;
  transporter ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
  });
  return transporter;
}

/**
 * Sends an e-mail through SMTP. Without SMTP_HOST (development only - production refuses to boot
 * without it) the message is written to the server log so flows like password reset can be tested.
 */
export const mailService = {
  async send(message: MailMessage): Promise<void> {
    const t = getTransporter();
    if (!t) {
      logger.info({ to: message.to, subject: message.subject }, `[DEV MAIL - not sent]\n${message.text}`);
      return;
    }
    await t.sendMail({ from: env.MAIL_FROM, ...message });
  },
};

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function passwordResetEmail(input: { to: string; name: string; link: string; ttlMinutes: number }): MailMessage {
  const name = escapeHtml(input.name);
  const link = escapeHtml(input.link);
  return {
    to: input.to,
    subject: 'Reset your password',
    text:
      `Hello ${input.name},\n\nWe received a request to reset your password.\n` +
      `Open this link within ${input.ttlMinutes} minutes to choose a new password:\n${input.link}\n\n` +
      `If you did not request this, you can ignore this e-mail - your password will not change.`,
    html:
      `<p>Hello ${name},</p><p>We received a request to reset your password.</p>` +
      `<p><a href="${link}">Choose a new password</a> (valid for ${input.ttlMinutes} minutes).</p>` +
      `<p>If you did not request this, you can ignore this e-mail - your password will not change.</p>`,
  };
}
