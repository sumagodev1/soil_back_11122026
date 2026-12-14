import type { Prisma, RecognitionCategory } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { fullName, people, personOf } from '../farmers/farmers.shared';
import { signedDownloadUrl } from '../files/files.service';
import { addDays, istStart, officerUsers } from '../field-work/field.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { officerRef, officerRefSelect } from '../officer-tasks/officer-tasks.shared';
import type { RecognitionInput, RecognitionOfficersQuery, RecognitionsQuery } from './recognitions.validator';

/**
 * Employee Recognition (step 18b): Admin Panel A15 and Officer App O9.1. Sent recognitions are never edited or
 * deleted; no scoring. OWN scope of `recognitions` = sent by the caller.
 */
const ENTITY = 'recognition';
const SENT_BY = 'SCT Admin';
export const CATEGORY_LABEL: Record<RecognitionCategory, string> = {
  EMPLOYEE_OF_THE_MONTH: 'Employee of the Month',
  EMPLOYEE_OF_THE_QUARTER: 'Employee of the Quarter',
  EMPLOYEE_OF_THE_YEAR: 'Employee of the Year',
};
const TEMPLATE = 'RECOGNITION_ANNOUNCEMENT';

const recognisedSelect = {
  id: true,
  firstName: true,
  lastName: true,
  photoKey: true,
  status: true,
  deletedAt: true,
  designation: { select: { name: true } },
} satisfies Prisma.OfficerProfileSelect;
type Recognised = Prisma.OfficerProfileGetPayload<{ select: typeof recognisedSelect }>;

function announcement(
  r: { category: RecognitionCategory; title: string; message: string; period: string; rewardText: string | null; sentAt: Date | null },
  o: Recognised,
) {
  return {
    category: r.category,
    title: r.title,
    message: r.message,
    recognisedEmployee: { id: o.id, name: fullName(o), photoKey: o.photoKey, position: o.designation?.name ?? null },
    period: r.period,
    rewardDetails: r.rewardText,
    sentAt: r.sentAt,
    sentBy: SENT_BY,
  };
}

/** Validates the input; returns the recognised officer and the recipient officer ids (live ACTIVE officers). */
async function resolveInput(db: Prisma.TransactionClient, input: RecognitionInput) {
  const issues: ErrorDetail[] = [];
  const o = await db.officerProfile.findUnique({ where: { id: input.officerId }, select: recognisedSelect });
  if (!o || o.deletedAt || o.status !== 'ACTIVE') issues.push({ field: 'body.officerId', message: 'Choose an active officer.' });
  let recipientIds: string[];
  if (input.recipients.mode === 'ALL') {
    recipientIds = (
      await db.officerProfile.findMany({ where: { deletedAt: null, status: 'ACTIVE' }, select: { id: true }, orderBy: { id: 'asc' } })
    ).map((r) => r.id);
  } else {
    const ids = input.recipients.officerIds;
    const rows = await db.officerProfile.findMany({
      where: { id: { in: ids } },
      select: { id: true, code: true, status: true, deletedAt: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    ids.forEach((id, i) => {
      const r = byId.get(id);
      if (!r || r.deletedAt || r.status !== 'ACTIVE')
        issues.push({ field: `body.recipients.officerIds.${i}`, message: `${r?.code ?? id} is not an active officer.` });
    });
    recipientIds = ids;
  }
  if (issues.length) throw new ValidationError(issues);
  return { recognised: o!, recipientIds };
}

/** Read counts: recipients who opened the announcement (O9.1) or read its notification. */
async function readCounts(ids: string[]) {
  if (!ids.length) return new Map<string, { total: number; read: number }>();
  const rows = await prisma.$queryRaw<{ id: string; total: number; read: number }[]>`
    SELECT r.recognition_id::text AS id, count(*)::int AS total,
           count(*) FILTER (WHERE r.read_at IS NOT NULL OR n.read_at IS NOT NULL)::int AS read
      FROM sct_recognition_recipients r
      LEFT JOIN sct_notifications n ON n.id = r.notification_id
     WHERE r.recognition_id = ANY(${ids}::uuid[])
     GROUP BY r.recognition_id`;
  return new Map(rows.map((r) => [r.id, { total: r.total, read: r.read }]));
}

const include = { officer: { select: officerRefSelect } } satisfies Prisma.RecognitionInclude;
type Row = Prisma.RecognitionGetPayload<{ include: typeof include }>;

async function dtos(rows: Row[]) {
  const [counts, by] = await Promise.all([readCounts(rows.map((r) => r.id)), people(rows.map((r) => r.sentById))]);
  return rows.map((r) => ({
    id: r.id,
    category: r.category,
    officer: officerRef(r.officer),
    period: r.period,
    title: r.title,
    recipientsMode: r.recipientsMode,
    recipientCount: counts.get(r.id)?.total ?? 0,
    readCount: counts.get(r.id)?.read ?? 0,
    sentAt: r.sentAt,
    sentBy: personOf(by, r.sentById),
  }));
}

async function detailOf(id: string) {
  const r = await prisma.recognition.findUniqueOrThrow({ where: { id }, include });
  const [[base], o, recipients] = await Promise.all([
    dtos([r]),
    prisma.officerProfile.findUniqueOrThrow({ where: { id: r.officerId }, select: recognisedSelect }),
    prisma.recognitionRecipient.findMany({
      where: { recognitionId: id },
      include: { officer: { select: officerRefSelect } },
      orderBy: [{ officer: { firstName: 'asc' } }, { officerId: 'asc' }],
    }),
  ]);
  const notes = await prisma.notification.findMany({
    where: { id: { in: recipients.map((x) => x.notificationId).filter((x): x is string => !!x) } },
    select: { id: true, readAt: true },
  });
  const noteRead = new Map(notes.map((n) => [n.id, n.readAt]));
  return {
    ...base!,
    message: r.message,
    rewardDetails: r.rewardText,
    announcement: announcement(r, o),
    recipients: recipients.map((x) => ({
      officer: officerRef(x.officer),
      hasLogin: !!x.userId,
      readAt: x.readAt ?? (x.notificationId ? (noteRead.get(x.notificationId) ?? null) : null),
    })),
  };
}

export const recognitionsService = {
  /** ACTIVE officers for the recognised-employee lookup and the Selected Officers list (≤ 500). */
  async officers(q: RecognitionOfficersQuery) {
    const rows = await prisma.officerProfile.findMany({
      where: {
        deletedAt: null,
        status: 'ACTIVE',
        ...(q.designationId ? { designationId: q.designationId } : {}),
        ...(q.districtId ? { areas: { some: { locationId: q.districtId } } } : {}),
        ...(q.search
          ? {
              OR: [
                { firstName: { contains: q.search, mode: 'insensitive' } },
                { lastName: { contains: q.search, mode: 'insensitive' } },
                { code: { contains: q.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        code: true,
        firstName: true,
        lastName: true,
        photoKey: true,
        designation: { select: { id: true, name: true } },
        areas: { select: { location: { select: { id: true, name: true } } } },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { code: 'asc' }],
      take: 500,
    });
    const users = await officerUsers(
      prisma,
      rows.map((r) => r.id),
    );
    return rows.map((o) => ({
      id: o.id,
      code: o.code,
      name: fullName(o),
      photoKey: o.photoKey,
      designation: o.designation,
      districts: o.areas.map((a) => a.location).sort((a, b) => a.name.localeCompare(b.name)),
      hasLogin: users.has(o.id),
    }));
  },

  async list(access: AccessContext, q: RecognitionsQuery) {
    const and: Prisma.RecognitionWhereInput[] = [];
    if (access.scopeOf('recognitions:list') !== 'ALL') and.push({ sentById: access.userId });
    if (q.category) and.push({ category: q.category });
    if (q.officerId) and.push({ officerId: q.officerId });
    if (q.from || q.to)
      and.push({ sentAt: { ...(q.from ? { gte: istStart(q.from) } : {}), ...(q.to ? { lt: istStart(addDays(q.to, 1)) } : {}) } });
    if (q.search)
      and.push({
        OR: [
          { title: { contains: q.search, mode: 'insensitive' } },
          { officer: { firstName: { contains: q.search, mode: 'insensitive' } } },
          { officer: { lastName: { contains: q.search, mode: 'insensitive' } } },
          { officer: { code: { contains: q.search, mode: 'insensitive' } } },
        ],
      });
    const where = { AND: and };
    const [rows, total] = await Promise.all([
      prisma.recognition.findMany({
        where,
        include,
        orderBy: [{ sentAt: q.sortOrder }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.recognition.count({ where }),
    ]);
    return paginated(await dtos(rows), total, q.page, q.limit);
  },

  async get(access: AccessContext, id: string) {
    const r = await prisma.recognition.findUnique({ where: { id }, select: { sentById: true } });
    if (!r || (access.scopeOf('recognitions:view') !== 'ALL' && r.sentById !== access.userId)) throw new NotFoundError('Recognition');
    return detailOf(id);
  },

  /** The announcement as Officers will see it, with the recipient counts (nothing is saved). */
  async preview(input: RecognitionInput) {
    const { recognised, recipientIds } = await resolveInput(prisma, input);
    const users = await officerUsers(prisma, recipientIds);
    return {
      announcement: announcement(
        {
          category: input.category,
          title: input.title,
          message: input.message,
          period: input.period,
          rewardText: input.rewardDetails ?? null,
          sentAt: null,
        },
        recognised,
      ),
      recipientCount: recipientIds.length,
      reachable: users.size,
      withoutLogin: recipientIds.length - users.size,
    };
  },

  /** Send: one row + one recipient row per officer; the users with a login are notified. */
  async send(access: AccessContext, input: RecognitionInput, client: ClientInfo) {
    const id = await afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          const { recognised, recipientIds } = await resolveInput(tx, input);
          const users = await officerUsers(tx, recipientIds);
          const now = new Date();
          const r = await tx.recognition.create({
            data: {
              category: input.category,
              officerId: recognised.id,
              period: input.period,
              title: input.title,
              message: input.message,
              rewardText: input.rewardDetails ?? null,
              recipientsMode: input.recipients.mode,
              sentById: access.userId,
              sentAt: now,
            },
          });
          await tx.recognitionRecipient.createMany({
            data: recipientIds.map((officerId) => ({ recognitionId: r.id, officerId, userId: users.get(officerId) ?? null })),
          });
          const userIds = [...new Set(users.values())];
          if (userIds.length) {
            await notify(
              {
                template: TEMPLATE,
                userIds,
                vars: {
                  title: input.title,
                  category: CATEGORY_LABEL[input.category],
                  officerName: fullName(recognised),
                  period: input.period,
                },
                deepLink: { screen: 'ANNOUNCEMENT_DETAILS', params: { announcementId: r.id } },
              },
              tx,
            );
            // Link each recipient to their notification (read count).
            await tx.$executeRaw`
              UPDATE sct_recognition_recipients rr SET notification_id = n.id
                FROM sct_notifications n
               WHERE rr.recognition_id = ${r.id}::uuid AND n.user_id = rr.user_id AND n.type = ${TEMPLATE}
                 AND n.deep_link -> 'params' ->> 'announcementId' = ${r.id}`;
          }
          await auditService.log(
            {
              actorId: access.userId,
              action: 'RECOGNITION_SENT',
              entityType: ENTITY,
              entityId: r.id,
              newValues: {
                category: input.category,
                officerId: recognised.id,
                period: input.period,
                title: input.title,
                recipientsMode: input.recipients.mode,
                recipientCount: recipientIds.length,
              },
              client,
            },
            tx,
          );
          return r.id;
        },
        { timeout: 60_000 },
      ),
    );
    return detailOf(id);
  },
};

// ── Officer App (O9.1) ──────────────────────────────────────────────────────
export const announcementsAppService = {
  /** O9.1: recipients only (404 otherwise); sets the recipient's read_at once. */
  async get(officerId: string, id: string, baseUrl: string) {
    const rec = await prisma.recognitionRecipient.findUnique({ where: { recognitionId_officerId: { recognitionId: id, officerId } } });
    if (!rec) throw new NotFoundError('Announcement');
    if (!rec.readAt)
      await prisma.recognitionRecipient.updateMany({
        where: { recognitionId: id, officerId, readAt: null },
        data: { readAt: new Date() },
      });
    const r = await prisma.recognition.findUniqueOrThrow({ where: { id } });
    const o = await prisma.officerProfile.findUniqueOrThrow({ where: { id: r.officerId }, select: recognisedSelect });
    const a = announcement(r, o);
    return {
      announcementId: r.id,
      ...a,
      recognisedEmployee: { ...a.recognisedEmployee, photoUrl: o.photoKey ? signedDownloadUrl(o.photoKey, baseUrl) : null },
    };
  },
};
