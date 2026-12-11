import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { NotFoundError } from '../../shared/errors/AppError';
import { registerFileAccess } from '../files/files.service';
import { people, personOf } from '../farmers/farmers.shared';
import { filesOf } from '../support/support.shared';

/**
 * Pieces shared by the Admin Panel's Distributor Queries and the Distributor app's queries (step 15): constants,
 * the admin response shapes (frontend/src/api/support.api.ts), attachments and their access rule.
 */
export const QUERY_ENTITY = 'distributor_query';
/** StoredFile refTypes: the query's attachment → distributor_query; a message's → distributor_query_message. */
export const QUERY_FILE_REF = QUERY_ENTITY;
export const QUERY_MESSAGE_FILE_REF = 'distributor_query_message';
export const QueryAudit = {
  CREATED: 'DISTRIBUTOR_QUERY_CREATED',
  FOLLOWED_UP: 'DISTRIBUTOR_QUERY_FOLLOWED_UP',
  REPLIED: 'DISTRIBUTOR_QUERY_REPLIED',
  CLOSED: 'DISTRIBUTOR_QUERY_CLOSED',
} as const;

/**
 * Attachments open for the distributor's linked user, Super Admin, the uploader (filesService.canOpen) and
 * distributor_queries:view with scope ALL, or OWN when the distributor was created by the caller.
 */
async function mayOpenQueryFile(access: AccessContext, queryId: string | undefined) {
  if (!queryId) return false;
  const q = await prisma.distributorQuery.findUnique({
    where: { id: queryId },
    select: { distributor: { select: { userId: true, createdById: true, deletedAt: true } } },
  });
  if (!q) return false;
  if (q.distributor.userId && q.distributor.userId === access.userId) return true;
  if (q.distributor.deletedAt) return false;
  const scope = access.scopeOf('distributor_queries:view');
  return scope === 'ALL' || (scope === 'OWN' && q.distributor.createdById === access.userId);
}
registerFileAccess(QUERY_FILE_REF, (access, refId) => mayOpenQueryFile(access, refId));
registerFileAccess(QUERY_MESSAGE_FILE_REF, async (access, refId) => {
  const m = await prisma.distributorQueryMessage.findUnique({ where: { id: refId }, select: { queryId: true } });
  return mayOpenQueryFile(access, m?.queryId);
});

/** The first attachment of each record: { key, fileName }. */
export async function attachmentsOf(refType: string, ids: string[]) {
  const files = await filesOf(refType, ids);
  const out = new Map<string, { key: string; fileName: string }>();
  for (const [id, list] of files) if (list[0]) out.set(id, { key: list[0].key, fileName: list[0].name });
  return out;
}

export const queryInclude = {
  distributor: {
    select: { id: true, code: true, businessName: true, mobile: true, createdById: true, tier: { select: { name: true } } },
  },
  category: { select: { id: true, name: true } },
  _count: { select: { messages: true } },
} satisfies Prisma.DistributorQueryInclude;
export type QueryRow = Prisma.DistributorQueryGetPayload<{ include: typeof queryInclude }>;

export function toQuery(q: QueryRow) {
  return {
    id: q.id,
    queryNo: q.queryNo,
    distributor: {
      id: q.distributor.id,
      code: q.distributor.code,
      businessName: q.distributor.businessName,
      tier: q.distributor.tier?.name ?? null,
      mobile: q.distributor.mobile,
    },
    category: q.category,
    subject: q.subject,
    status: q.status,
    messageCount: q._count.messages,
    lastMessageAt: q.lastMessageAt,
    lastMessageBy: q.lastMessageBy,
    createdAt: q.createdAt,
    closedAt: q.closedAt,
  };
}

export function queryMessageDto(
  m: { id: string; senderKind: 'DISTRIBUTOR' | 'ADMIN'; authorId: string | null; body: string; createdAt: Date },
  users: Map<string, { id: string; name: string }>,
  attachment: { key: string; fileName: string } | null,
) {
  return {
    id: m.id,
    senderKind: m.senderKind,
    author: personOf(users, m.authorId),
    body: m.body,
    attachment,
    createdAt: m.createdAt,
  };
}

/** DistributorQueryDetail: the row plus description, attachment, the thread (oldest first) and close details. */
export async function queryDetail(id: string) {
  const q = await prisma.distributorQuery.findUnique({ where: { id }, include: queryInclude });
  if (!q) throw new NotFoundError('Query');
  const messages = await prisma.distributorQueryMessage.findMany({
    where: { queryId: id },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const [own, msgFiles, users] = await Promise.all([
    attachmentsOf(QUERY_FILE_REF, [id]),
    attachmentsOf(
      QUERY_MESSAGE_FILE_REF,
      messages.map((m) => m.id),
    ),
    people([q.closedById, ...messages.map((m) => m.authorId)]),
  ]);
  return {
    ...toQuery(q),
    description: q.description,
    attachment: own.get(id) ?? null,
    messages: messages.map((m) => queryMessageDto(m, users, msgFiles.get(m.id) ?? null)),
    closedBy: personOf(users, q.closedById),
    closeReason: q.closeReason,
    updatedAt: q.updatedAt,
  };
}

/** Locks the query row for the rest of the transaction and returns it. */
export async function lockQuery(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_distributor_queries WHERE id = ${id}::uuid FOR UPDATE`;
  const q = await tx.distributorQuery.findUnique({ where: { id } });
  if (!q) throw new NotFoundError('Query');
  return q;
}
