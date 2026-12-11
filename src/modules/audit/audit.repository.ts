import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

export const auditSelect = {
  id: true,
  action: true,
  entityType: true,
  entityId: true,
  oldValues: true,
  newValues: true,
  ipAddress: true,
  userAgent: true,
  requestId: true,
  createdAt: true,
  actorId: true,
  actor: { select: { id: true, email: true, username: true, firstName: true, lastName: true } },
} satisfies Prisma.AuditLogSelect;

export type AuditRow = Prisma.AuditLogGetPayload<{ select: typeof auditSelect }>;

export const auditRepository = {
  async list(where: Prisma.AuditLogWhereInput, order: 'asc' | 'desc', skip: number, take: number) {
    const [rows, total] = await prisma.$transaction([
      prisma.auditLog.findMany({ where, orderBy: [{ createdAt: order }, { id: order }], skip, take, select: auditSelect }),
      prisma.auditLog.count({ where }),
    ]);
    return { rows, total };
  },

  findById: (id: string) => prisma.auditLog.findUnique({ where: { id }, select: auditSelect }),

  /** Keyset-paginated batch for streaming exports (stable even while new rows arrive). */
  batch(where: Prisma.AuditLogWhereInput, order: 'asc' | 'desc', take: number, cursorId?: string) {
    return prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: order }, { id: order }],
      take,
      ...(cursorId && { cursor: { id: cursorId }, skip: 1 }),
      select: auditSelect,
    });
  },

  async distinctValues() {
    const [actions, entityTypes] = await Promise.all([
      prisma.auditLog.findMany({ distinct: ['action'], select: { action: true }, orderBy: { action: 'asc' } }),
      prisma.auditLog.findMany({
        distinct: ['entityType'],
        where: { entityType: { not: null } },
        select: { entityType: true },
        orderBy: { entityType: 'asc' },
      }),
    ]);
    return { actions: actions.map((a) => a.action), entityTypes: entityTypes.map((e) => e.entityType!) };
  },
};
