import type { Request } from 'express';

/** Client details recorded with sessions, login attempts and audit logs. */
export interface ClientInfo {
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string | null;
}

export function getClientInfo(req: Request): ClientInfo {
  // req.ip honours the "trust proxy" setting, so X-Forwarded-For is only used behind a trusted proxy.
  const ip = req.ip ?? req.socket.remoteAddress ?? null;
  return {
    ipAddress: ip ? ip.replace(/^::ffff:/, '').slice(0, 45) : null,
    userAgent: req.get('user-agent')?.slice(0, 500) ?? null,
    requestId: req.id ? String(req.id) : null,
  };
}
