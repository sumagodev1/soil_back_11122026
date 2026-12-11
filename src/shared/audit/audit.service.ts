import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { logger } from '../../utils/logger';
import type { ClientInfo } from '../../utils/requestContext';
import type { AuditActionName } from './auditActions';

export interface AuditEntry {
  actorId: string | null;
  action: AuditActionName;
  entityType?: string;
  entityId?: string;
  oldValues?: Record<string, unknown> | null;
  newValues?: Record<string, unknown> | null;
  client?: ClientInfo;
}

/** Keys that must never end up in the audit trail, at any depth. */
const SENSITIVE_KEYS = /password|token|secret/i;

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SENSITIVE_KEYS.test(k) ? '[REDACTED]' : scrub(v)]),
    );
  }
  return value;
}

type Db = Pick<Prisma.TransactionClient, 'auditLog'>;

/**
 * Writes an audit record.
 * - Pass `tx` to write inside the same transaction as the change (all-or-nothing).
 * - Without `tx`, a failure to write the audit record is logged but never breaks the request.
 */
export const auditService = {
  async log(entry: AuditEntry, tx?: Db): Promise<void> {
    const data: Prisma.AuditLogUncheckedCreateInput = {
      actorId: entry.actorId,
      action: entry.action,
      entityType: entry.entityType ?? null,
      entityId: entry.entityId ?? null,
      oldValues: entry.oldValues ? (scrub(entry.oldValues) as Prisma.InputJsonValue) : undefined,
      newValues: entry.newValues ? (scrub(entry.newValues) as Prisma.InputJsonValue) : undefined,
      ipAddress: entry.client?.ipAddress ?? null,
      userAgent: entry.client?.userAgent ?? null,
      requestId: entry.client?.requestId ?? null,
    };
    if (tx) {
      await tx.auditLog.create({ data });
      return;
    }
    try {
      await prisma.auditLog.create({ data });
    } catch (err) {
      logger.error({ err, action: entry.action }, 'Failed to write audit log');
    }
  },
};
