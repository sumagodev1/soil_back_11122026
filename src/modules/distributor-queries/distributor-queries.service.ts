import type { DistributorQueryStatus, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { istDayStart, nextDay, people } from '../farmers/farmers.shared';
import { filesService } from '../files/files.service';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { activeUser } from '../support/support.shared';
import {
  lockQuery,
  QUERY_ENTITY,
  QUERY_MESSAGE_FILE_REF,
  QueryAudit,
  queryDetail,
  queryInclude,
  queryMessageDto,
  toQuery,
} from './distributor-queries.shared';
import type { CloseQueryInput, QueriesQuery, QueryReplyInput } from './distributor-queries.validator';

/**
 * Distributor Queries (Admin Panel §8.9, DA30): list with filters and counts, the thread, replies (→ REPLIED,
 * the distributor is notified) and close. OWN scope = distributors the caller created. Messages are never edited
 * or deleted.
 */
const DEFAULT_STATUSES: DistributorQueryStatus[] = ['OPEN', 'REPLIED'];

/**
 * The query for an admin view or action: 404 when missing or the distributor is deleted; OWN scope checked on
 * every key. Actions pass their action key AND distributor_queries:view (403 without it, as on GET /:id).
 */
async function findQuery(access: AccessContext, id: string, keys: string | string[]) {
  const q = await prisma.distributorQuery.findUnique({
    where: { id },
    select: { id: true, distributor: { select: { createdById: true, deletedAt: true } } },
  });
  if (!q || q.distributor.deletedAt) throw new NotFoundError('Query');
  for (const key of ([] as string[]).concat(keys)) assertOwnership(access, key, q.distributor.createdById);
  return q;
}

/** The distributor's linked user, when it is active (live profile). */
async function distributorUser(tx: Prisma.TransactionClient, distributorId: string) {
  const d = await tx.distributorProfile.findFirst({ where: { id: distributorId, deletedAt: null }, select: { userId: true } });
  return activeUser(tx, d?.userId);
}

async function notifyDistributor(
  tx: Prisma.TransactionClient,
  q: { id: string; distributorId: string; queryNo: string; subject: string },
  template: 'QUERY_REPLIED' | 'QUERY_CLOSED',
) {
  const userId = await distributorUser(tx, q.distributorId);
  if (!userId) return 0;
  return notify(
    {
      template,
      userIds: [userId],
      vars: { queryNo: q.queryNo, subject: q.subject },
      deepLink: { screen: 'QUERY_DETAILS', params: { queryId: q.id } },
    },
    tx,
  );
}

export const queriesService = {
  async list(access: AccessContext, q: QueriesQuery) {
    const own = ownershipFilter(access, 'distributor_queries:list');
    const where: Prisma.DistributorQueryWhereInput = {
      distributor: { deletedAt: null, ...(own.createdById ? { createdById: own.createdById } : {}) },
      status: { in: q.status ?? DEFAULT_STATUSES },
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(q.distributorId ? { distributorId: q.distributorId } : {}),
      ...(q.from || q.to
        ? { createdAt: { ...(q.from ? { gte: istDayStart(q.from) } : {}), ...(q.to ? { lt: istDayStart(nextDay(q.to)) } : {}) } }
        : {}),
    };
    if (q.search) {
      const s = q.search;
      where.OR = [
        { queryNo: { contains: s, mode: 'insensitive' } },
        { subject: { contains: s, mode: 'insensitive' } },
        { distributor: { businessName: { contains: s, mode: 'insensitive' } } },
        { distributor: { ownerName: { contains: s, mode: 'insensitive' } } },
        { distributor: { code: { contains: s, mode: 'insensitive' } } },
        { distributor: { mobile: { contains: s } } },
      ];
    }
    const [rows, total] = await Promise.all([
      prisma.distributorQuery.findMany({
        where,
        include: queryInclude,
        orderBy: [{ [q.sortBy]: q.sortOrder }, { createdAt: q.sortOrder }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.distributorQuery.count({ where }),
    ]);
    return paginated(rows.map(toQuery), total, q.page, q.limit);
  },

  /** Count chips over the caller's scope. */
  async counts(access: AccessContext) {
    const own = ownershipFilter(access, 'distributor_queries:list');
    const rows = await prisma.distributorQuery.groupBy({
      by: ['status'],
      where: { distributor: { deletedAt: null, ...(own.createdById ? { createdById: own.createdById } : {}) } },
      _count: { _all: true },
    });
    const n = (s: DistributorQueryStatus) => rows.find((r) => r.status === s)?._count._all ?? 0;
    return { open: n('OPEN'), replied: n('REPLIED'), closed: n('CLOSED') };
  },

  async get(access: AccessContext, id: string) {
    await findQuery(access, id, 'distributor_queries:view');
    return queryDetail(id);
  },

  /** Reply (10–1000, optional QUERY_ATTACHMENT): → REPLIED, last message by ADMIN, the distributor is notified. CLOSED: 409. */
  async reply(access: AccessContext, id: string, input: QueryReplyInput, client: ClientInfo) {
    await findQuery(access, id, ['distributor_queries:create', 'distributor_queries:view']);
    const { msg, attachment } = await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const q = await lockQuery(tx, id);
        if (q.status === 'CLOSED') throw new ConflictError('This query is closed.');
        const now = new Date();
        const msg = await tx.distributorQueryMessage.create({
          data: { queryId: id, senderKind: 'ADMIN', authorId: access.userId, body: input.body, createdAt: now },
        });
        const files = input.attachmentFileKey
          ? await filesService.attach(
              access,
              [input.attachmentFileKey],
              ['QUERY_ATTACHMENT'],
              { type: QUERY_MESSAGE_FILE_REF, id: msg.id },
              tx,
            )
          : [];
        await tx.distributorQuery.update({ where: { id }, data: { status: 'REPLIED', lastMessageAt: now, lastMessageBy: 'ADMIN' } });
        await auditService.log(
          {
            actorId: access.userId,
            action: QueryAudit.REPLIED,
            entityType: QUERY_ENTITY,
            entityId: id,
            oldValues: { status: q.status },
            newValues: { status: 'REPLIED', messageId: msg.id, queryNo: q.queryNo, attachment: files.length > 0 },
            client,
          },
          tx,
        );
        await notifyDistributor(tx, q, 'QUERY_REPLIED');
        return { msg, attachment: files[0] ? { key: files[0].fileKey, fileName: files[0].name } : null };
      }),
    );
    return queryMessageDto(msg, await people([msg.authorId]), attachment);
  },

  /** Close with an optional reason (≤ 500). Already CLOSED: 409. The distributor is notified. */
  async close(access: AccessContext, id: string, input: CloseQueryInput, client: ClientInfo) {
    await findQuery(access, id, ['distributor_queries:edit', 'distributor_queries:view']);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const q = await lockQuery(tx, id);
        if (q.status === 'CLOSED') throw new ConflictError('This query is already closed.');
        await tx.distributorQuery.update({
          where: { id },
          data: { status: 'CLOSED', closedAt: new Date(), closedById: access.userId, closeReason: input.reason ?? null },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: QueryAudit.CLOSED,
            entityType: QUERY_ENTITY,
            entityId: id,
            oldValues: { status: q.status },
            newValues: { status: 'CLOSED', reason: input.reason ?? null, queryNo: q.queryNo },
            client,
          },
          tx,
        );
        await notifyDistributor(tx, q, 'QUERY_CLOSED');
      }),
    );
    return queryDetail(id);
  },
};
