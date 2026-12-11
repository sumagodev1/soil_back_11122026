import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService } from '../files/files.service';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { queryOpeners } from '../support/support.recipients';
import { nextDailyNumber } from '../support/support.shared';
import { attachmentsOf, lockQuery, QUERY_ENTITY, QUERY_FILE_REF, QUERY_MESSAGE_FILE_REF, QueryAudit } from './distributor-queries.shared';
import type { FollowUpInput, OwnQueriesQuery, RaiseQueryInput } from './distributor-queries.validator';

/**
 * The Distributor app's queries to SCT (Distributor App Module 17, D13.4–D13.7). Role-based (the
 * distributor-app router's own-profile guard; approval not required). Own queries only (404 otherwise).
 */
const CATEGORY_LIST = 'distributor_query_category';
const CLOSED_MESSAGE = 'This query is closed. Please raise a new query.';
type Attachment = { fileKey: string; fileName: string } | null;
const asAttachment = (a: { key: string; fileName: string } | undefined): Attachment =>
  a ? { fileKey: a.key, fileName: a.fileName } : null;

async function ownQuery(distributorId: string, id: string) {
  const q = await prisma.distributorQuery.findFirst({ where: { id, distributorId } });
  if (!q) throw new NotFoundError('Query');
  return q;
}

/**
 * Admins who can list AND open this query (distributor_queries:list and :view, each with scope ALL or OWN for the
 * distributor's creator) and every Super Admin — the alert deep-links to the query.
 */
async function notifyAdmins(
  tx: Prisma.TransactionClient,
  q: { id: string; queryNo: string; subject: string; distributorId: string },
  event: 'New query' | 'Follow-up',
) {
  const d = await tx.distributorProfile.findUniqueOrThrow({
    where: { id: q.distributorId },
    select: { businessName: true, createdById: true },
  });
  const userIds = await queryOpeners(tx, d.createdById);
  return notify(
    {
      template: 'DISTRIBUTOR_QUERY_ADMIN',
      userIds,
      vars: { distributorName: d.businessName, queryNo: q.queryNo, subject: q.subject, event },
      deepLink: { screen: 'DISTRIBUTOR_QUERY', params: { queryId: q.id } },
    },
    tx,
  );
}

export const distributorQueriesAppService = {
  /** D13 options: active query categories. */
  async options() {
    const categories = await prisma.masterValue.findMany({
      where: { type: CATEGORY_LIST, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true },
    });
    return { categories };
  },

  /** D13.4: own queries, newest first. */
  async list(distributorId: string, q: OwnQueriesQuery) {
    const where: Prisma.DistributorQueryWhereInput = { distributorId, ...(q.status?.length ? { status: { in: q.status } } : {}) };
    const [rows, total] = await Promise.all([
      prisma.distributorQuery.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: { id: true, queryNo: true, subject: true, status: true, updatedAt: true, category: { select: { name: true } } },
      }),
      prisma.distributorQuery.count({ where }),
    ]);
    return paginated(
      rows.map((r) => ({
        queryId: r.id,
        queryNo: r.queryNo,
        subject: r.subject,
        category: r.category.name,
        status: r.status,
        // updated_at moves only on distributor-visible changes (raise, follow-up, admin reply, close), so a close
        // shows as the last update too; last_message_at stays the admin list's "Last message".
        lastUpdatedAt: r.updatedAt,
      })),
      total,
      q.page,
      q.limit,
    );
  },

  /** D13.5: raise a query (OPEN). Admins are notified (DISTRIBUTOR_QUERY_ADMIN, "New query"). */
  async raise(access: AccessContext, distributorId: string, input: RaiseQueryInput, client: ClientInfo) {
    const category = await prisma.masterValue.findUnique({ where: { id: input.categoryId }, select: { type: true, isActive: true } });
    if (!category || category.type !== CATEGORY_LIST || !category.isActive)
      throw new ValidationError([{ field: 'body.categoryId', message: 'Choose a category from the list' }]);
    const q = await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const now = new Date();
        const queryNo = await nextDailyNumber(tx, 'QRY', now);
        const row = await tx.distributorQuery.create({
          data: {
            queryNo,
            distributorId,
            categoryId: input.categoryId,
            subject: input.subject,
            description: input.description,
            lastMessageAt: now,
            lastMessageBy: 'DISTRIBUTOR',
            createdById: access.userId,
            createdAt: now,
          },
        });
        if (input.attachmentFileKey)
          await filesService.attach(access, [input.attachmentFileKey], ['QUERY_ATTACHMENT'], { type: QUERY_FILE_REF, id: row.id }, tx);
        await auditService.log(
          {
            actorId: access.userId,
            action: QueryAudit.CREATED,
            entityType: QUERY_ENTITY,
            entityId: row.id,
            newValues: { queryNo, distributorId, categoryId: input.categoryId, attachment: !!input.attachmentFileKey },
            client,
          },
          tx,
        );
        await notifyAdmins(tx, row, 'New query');
        return row;
      }),
    );
    return { queryId: q.id, queryNo: q.queryNo, status: q.status, createdAt: q.createdAt };
  },

  /** D13.6: the thread of an own query (oldest first); canFollowUp until it is CLOSED. */
  async get(distributorId: string, id: string) {
    const q = await prisma.distributorQuery.findFirst({
      where: { id, distributorId },
      include: { category: { select: { name: true } }, messages: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    });
    if (!q) throw new NotFoundError('Query');
    const [own, msgFiles] = await Promise.all([
      attachmentsOf(QUERY_FILE_REF, [q.id]),
      attachmentsOf(
        QUERY_MESSAGE_FILE_REF,
        q.messages.map((m) => m.id),
      ),
    ]);
    return {
      queryId: q.id,
      queryNo: q.queryNo,
      category: q.category.name,
      subject: q.subject,
      description: q.description,
      status: q.status,
      createdAt: q.createdAt,
      attachment: asAttachment(own.get(q.id)),
      messages: q.messages.map((m) => ({
        senderType: m.senderKind,
        message: m.body,
        attachment: asAttachment(msgFiles.get(m.id)),
        at: m.createdAt,
      })),
      canFollowUp: q.status !== 'CLOSED',
    };
  },

  /** D13.7: a follow-up (1–1000): the query goes back to OPEN and admins are told ("Follow-up"). CLOSED: 409. */
  async followUp(access: AccessContext, distributorId: string, id: string, input: FollowUpInput, client: ClientInfo) {
    await ownQuery(distributorId, id);
    return afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const q = await lockQuery(tx, id);
        if (q.status === 'CLOSED') throw new ConflictError(CLOSED_MESSAGE);
        const now = new Date();
        const msg = await tx.distributorQueryMessage.create({
          data: { queryId: id, senderKind: 'DISTRIBUTOR', authorId: access.userId, body: input.message, createdAt: now },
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
        await tx.distributorQuery.update({ where: { id }, data: { status: 'OPEN', lastMessageAt: now, lastMessageBy: 'DISTRIBUTOR' } });
        await auditService.log(
          {
            actorId: access.userId,
            action: QueryAudit.FOLLOWED_UP,
            entityType: QUERY_ENTITY,
            entityId: id,
            oldValues: { status: q.status },
            newValues: { status: 'OPEN', messageId: msg.id, attachment: files.length > 0 },
            client,
          },
          tx,
        );
        await notifyAdmins(tx, q, 'Follow-up');
        return {
          queryId: id,
          status: 'OPEN' as const,
          message: {
            senderType: 'DISTRIBUTOR' as const,
            message: msg.body,
            attachment: files[0] ? { fileKey: files[0].fileKey, fileName: files[0].name } : null,
            at: msg.createdAt,
          },
        };
      }),
    );
  },
};
