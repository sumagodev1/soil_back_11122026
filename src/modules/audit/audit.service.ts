import type { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilterBy, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { NotFoundError } from '../../shared/errors/AppError';
import { csvRow } from '../../utils/csv';
import { logger } from '../../utils/logger';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { auditRepository, type AuditRow } from './audit.repository';
import type { ExportAuditQuery, ListAuditQuery, ListLoginAttemptsQuery } from './audit.validator';

/** Upper bound for one export, so a single request cannot stream the whole table forever. */
export const MAX_EXPORT_ROWS = 50_000;
const BATCH = 1_000;

type Filters = Omit<ExportAuditQuery, 'sortOrder'>;

/** OWN scope on audit permissions = only entries where you are the actor. */
function buildWhere(access: AccessContext, key: string, f: Filters): Prisma.AuditLogWhereInput {
  return {
    ...ownershipFilterBy(access, key, 'actorId'),
    ...(f.action?.length && { action: { in: f.action } }),
    ...(f.entityType && { entityType: f.entityType }),
    ...(f.entityId && { entityId: f.entityId }),
    ...(f.actorId && { actorId: f.actorId }),
    ...((f.from || f.to) && { createdAt: { ...(f.from && { gte: f.from }), ...(f.to && { lte: f.to }) } }),
    ...(f.search && {
      OR: [
        { action: { contains: f.search, mode: 'insensitive' } },
        { entityType: { contains: f.search, mode: 'insensitive' } },
        { entityId: { contains: f.search, mode: 'insensitive' } },
        { ipAddress: { contains: f.search } },
        { actor: { email: { contains: f.search, mode: 'insensitive' } } },
      ],
    }),
  };
}

const actorName = (a: AuditRow['actor']) => (a ? [a.firstName, a.lastName].filter(Boolean).join(' ') : 'System');

function toDto(r: AuditRow) {
  return { ...r, actor: r.actor ? { ...r.actor, name: actorName(r.actor) } : null };
}

export const auditLogsService = {
  async list(access: AccessContext, q: ListAuditQuery) {
    const where = buildWhere(access, 'audit_logs:list', q);
    const { skip, take } = paging(q.page, q.limit);
    const { rows, total } = await auditRepository.list(where, q.sortOrder, skip, take);
    return paginated(rows.map(toDto), total, q.page, q.limit);
  },

  async get(access: AccessContext, id: string) {
    const row = await auditRepository.findById(id);
    if (!row) throw new NotFoundError('Audit log entry');
    assertOwnership(access, 'audit_logs:view', row.actorId);
    return toDto(row);
  },

  /** Distinct actions and entity types, for the filter dropdowns. */
  meta() {
    return auditRepository.distinctValues();
  },

  /**
   * Streams matching entries as CSV in batches of 1,000 (constant memory).
   * The export itself is audited, including the filters used and the number of rows.
   */
  async exportCsv(access: AccessContext, q: ExportAuditQuery, res: Response, client: ClientInfo): Promise<void> {
    const where = buildWhere(access, 'audit_logs:export', q);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audit-logs-${stamp}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.write('﻿'); // BOM so Excel opens UTF-8 correctly
    res.write(
      csvRow(['Timestamp', 'Action', 'Entity Type', 'Entity ID', 'Actor', 'Actor Email', 'IP Address', 'User Agent', 'Old Values', 'New Values', 'Request ID']),
    );

    let written = 0;
    let cursor: string | undefined;
    try {
      while (written < MAX_EXPORT_ROWS) {
        const rows = await auditRepository.batch(where, q.sortOrder, Math.min(BATCH, MAX_EXPORT_ROWS - written), cursor);
        if (rows.length === 0) break;
        let chunk = '';
        for (const r of rows) {
          chunk += csvRow([
            r.createdAt, r.action, r.entityType, r.entityId, actorName(r.actor), r.actor?.email,
            r.ipAddress, r.userAgent, r.oldValues, r.newValues, r.requestId,
          ]);
        }
        written += rows.length;
        cursor = rows[rows.length - 1]!.id;
        if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve)); // back-pressure
        if (rows.length < BATCH) break;
      }
    } catch (err) {
      // Headers are already sent, so the error handler cannot reply; end the stream and log.
      logger.error({ err }, 'Audit log export failed mid-stream');
      res.end();
      return;
    }
    res.end();

    await auditService.log({
      actorId: access.userId,
      action: AuditAction.AUDIT_LOGS_EXPORTED,
      entityType: 'audit_log',
      newValues: { filters: q, rows: written, truncated: written >= MAX_EXPORT_ROWS },
      client,
    });
  },

  /** Raw login attempts (successful and failed). OWN scope = only your own attempts. */
  async loginAttempts(access: AccessContext, q: ListLoginAttemptsQuery) {
    const where: Prisma.LoginAttemptWhereInput = {
      ...ownershipFilterBy(access, 'audit_logs:list', 'userId'),
      ...(q.success !== undefined && { success: q.success }),
      ...(q.email && { email: { contains: q.email.toLowerCase() } }),
      ...(q.ipAddress && { ipAddress: q.ipAddress }),
      ...(q.userId && { userId: q.userId }),
      ...((q.from || q.to) && { createdAt: { ...(q.from && { gte: q.from }), ...(q.to && { lte: q.to }) } }),
    };
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await prisma.$transaction([
      prisma.loginAttempt.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take,
        select: {
          id: true, email: true, success: true, failureReason: true, ipAddress: true, userAgent: true, createdAt: true,
          user: { select: { id: true, email: true, firstName: true, lastName: true } },
        },
      }),
      prisma.loginAttempt.count({ where }),
    ]);
    return paginated(rows, total, q.page, q.limit);
  },
};
