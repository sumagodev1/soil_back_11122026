import { randomUUID } from 'node:crypto';
import type { Prisma, WeeklyReportStatus } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { istDateTime, sendExport } from '../commerce/commerce.export';
import { fullName, people, personOf } from '../farmers/farmers.shared';
import { filesService, registerFileAccess, signedDownloadUrl } from '../files/files.service';
import { addDays, istStart, officerUsers } from '../field-work/field.shared';
import { assertFieldExportSize, assertSameSubmission, dayLabel, isUniqueViolation, istDayOf } from '../field-work/visits.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { officerRef, officerRefSelect, taskFiles } from '../officer-tasks/officer-tasks.shared';
import { recipients } from '../support/support.recipients';
import type {
  ClarificationInput,
  MyReportsQuery,
  ReviewInput,
  SubmitReportInput,
  WeeklyReportsExportQuery,
  WeeklyReportsQuery,
} from './weekly-reports.validator';

/**
 * Weekly Distributor Reports (step 18b): Admin Panel A14 and Officer App O8. Reports are never edited or deleted.
 * OWN scope of `weekly_reports` = the Officer was created by the caller.
 */
export const WEEKLY_REPORT_FILE_REF = 'weekly_report';
const ENTITY = 'weekly_report';
const STALE = 'This report was changed by someone else. Reload it and try again.';
const STATUS_LABEL: Record<WeeklyReportStatus, string> = {
  SUBMITTED: 'Submitted',
  REVIEWED: 'Reviewed',
  CLARIFICATION_REQUIRED: 'Clarification Required',
};

// The report's officer, Super Admin, weekly_reports:view (+OWN officer).
registerFileAccess(WEEKLY_REPORT_FILE_REF, async (access, refId) => {
  const r = await prisma.weeklyReport.findUnique({
    where: { id: refId },
    select: { officer: { select: { userId: true, createdById: true } } },
  });
  if (!r) return false;
  if (r.officer.userId === access.userId) return true;
  const scope = access.scopeOf('weekly_reports:view');
  return scope === 'ALL' || (scope === 'OWN' && r.officer.createdById === access.userId);
});

const officerScope = (access: AccessContext, key: string): Prisma.OfficerProfileWhereInput | undefined =>
  access.scopeOf(key) === 'ALL' ? undefined : { createdById: access.userId };
const include = { officer: { select: { ...officerRefSelect, createdById: true } } } satisfies Prisma.WeeklyReportInclude;
type Row = Prisma.WeeklyReportGetPayload<{ include: typeof include }>;

const dto = (r: Row) => ({
  id: r.id,
  officer: officerRef(r.officer),
  submittedAt: r.submittedAt,
  fileCount: r.fileKeys.length,
  coveredDistributorCount: r.coveredDistributorIds.length,
  status: r.status,
  reviewedAt: r.reviewedAt,
  clarificationAt: r.clarificationAt,
});

function listWhere(access: AccessContext, key: string, q: WeeklyReportsQuery | WeeklyReportsExportQuery) {
  const and: Prisma.WeeklyReportWhereInput[] = [];
  const scope = officerScope(access, key);
  if (scope) and.push({ officer: scope });
  if (q.officerId) and.push({ officerId: q.officerId });
  if (q.status) and.push({ status: { in: q.status } });
  if (q.distributorId) and.push({ coveredDistributorIds: { has: q.distributorId } });
  if (q.from || q.to)
    and.push({ submittedAt: { ...(q.from ? { gte: istStart(q.from) } : {}), ...(q.to ? { lt: istStart(addDays(q.to, 1)) } : {}) } });
  if (q.search)
    and.push({
      officer: {
        OR: [
          { firstName: { contains: q.search, mode: 'insensitive' } },
          { lastName: { contains: q.search, mode: 'insensitive' } },
          { code: { contains: q.search, mode: 'insensitive' } },
        ],
      },
    });
  return { AND: and };
}

async function coveredOf(ids: string[]) {
  if (!ids.length) return [];
  const rows = await prisma.distributorProfile.findMany({
    where: { id: { in: ids } },
    select: { id: true, code: true, businessName: true, tier: { select: { id: true, name: true } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((d): d is NonNullable<typeof d> => !!d);
}

async function detailOf(r: Row) {
  const [files, covered, by] = await Promise.all([
    taskFiles(r.fileKeys),
    coveredOf(r.coveredDistributorIds),
    people([r.reviewedById, r.clarificationById]),
  ]);
  return {
    ...dto(r),
    files,
    additionalInformation: r.additionalInfo,
    coveredDistributors: covered.map((d) => ({ id: d.id, code: d.code, businessName: d.businessName, tier: d.tier })),
    review: r.reviewedAt ? { remarks: r.reviewRemarks, by: personOf(by, r.reviewedById), at: r.reviewedAt } : null,
    clarification: r.clarificationAt
      ? { remarks: r.clarificationRemarks, by: personOf(by, r.clarificationById), at: r.clarificationAt }
      : null,
    updatedAt: r.updatedAt,
  };
}

async function scoped(access: AccessContext, id: string) {
  const scope = officerScope(access, 'weekly_reports:view');
  const r = await prisma.weeklyReport.findFirst({ where: { id, ...(scope ? { officer: scope } : {}) }, include });
  if (!r) throw new NotFoundError('Weekly report');
  return r;
}

const adminRemarksOf = (r: { status: WeeklyReportStatus; clarificationRemarks: string | null; reviewRemarks: string | null }) =>
  r.status === 'CLARIFICATION_REQUIRED' ? r.clarificationRemarks : r.reviewRemarks;

export const weeklyReportsService = {
  async officers(access: AccessContext) {
    const scope = officerScope(access, 'weekly_reports:list');
    const rows = await prisma.officerProfile.findMany({
      where: { deletedAt: null, ...(scope ?? {}) },
      select: { id: true, code: true, firstName: true, lastName: true, status: true },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { code: 'asc' }],
      take: 500,
    });
    return rows.map((o) => ({ id: o.id, code: o.code, name: fullName(o), status: o.status }));
  },

  async counts(access: AccessContext) {
    const scope = officerScope(access, 'weekly_reports:list');
    const own = scope ? { officer: scope } : {};
    const [submitted, reviewed, clarificationRequired] = await Promise.all(
      (['SUBMITTED', 'REVIEWED', 'CLARIFICATION_REQUIRED'] as const).map((status) =>
        prisma.weeklyReport.count({ where: { ...own, status } }),
      ),
    );
    return { submitted: submitted!, reviewed: reviewed!, clarificationRequired: clarificationRequired! };
  },

  async list(access: AccessContext, q: WeeklyReportsQuery) {
    const where = listWhere(access, 'weekly_reports:list', q);
    const [rows, total] = await Promise.all([
      prisma.weeklyReport.findMany({
        where,
        include,
        orderBy: [{ submittedAt: q.sortOrder }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.weeklyReport.count({ where }),
    ]);
    return paginated(rows.map(dto), total, q.page, q.limit);
  },

  async export(access: AccessContext, q: WeeklyReportsExportQuery, res: Response) {
    const where = listWhere(access, 'weekly_reports:export', q);
    assertFieldExportSize(await prisma.weeklyReport.count({ where }));
    const rows = await prisma.weeklyReport.findMany({ where, include, orderBy: [{ submittedAt: q.sortOrder }, { id: 'desc' }] });
    await sendExport(
      res,
      q.format,
      'weekly-reports',
      [
        'Submitted At',
        'Officer Code',
        'Officer',
        'Files',
        'Covered Distributors',
        'Status',
        'Reviewed At',
        'Review Remarks',
        'Clarification At',
        'Clarification Remarks',
      ],
      rows.map((r) => [
        istDateTime(r.submittedAt),
        r.officer.code,
        fullName(r.officer),
        r.fileKeys.length,
        r.coveredDistributorIds.length,
        STATUS_LABEL[r.status],
        istDateTime(r.reviewedAt),
        r.reviewRemarks ?? '',
        istDateTime(r.clarificationAt),
        r.clarificationRemarks ?? '',
      ]),
    );
  },

  async get(access: AccessContext, id: string) {
    return detailOf(await scoped(access, id));
  },

  /** Download all: short-lived signed links (same expiry as other downloads). */
  async files(access: AccessContext, id: string, baseUrl: string) {
    const r = await scoped(access, id);
    const files = await taskFiles(r.fileKeys);
    return { files: files.map((f) => ({ ...f, url: signedDownloadUrl(f.fileKey, baseUrl) })) };
  },

  /** Mark Reviewed (SUBMITTED / CLARIFICATION_REQUIRED) or Request Clarification (SUBMITTED only). The officer is told. */
  async review(
    access: AccessContext,
    id: string,
    to: 'REVIEWED' | 'CLARIFICATION_REQUIRED',
    input: ReviewInput | ClarificationInput,
    client: ClientInfo,
  ) {
    await scoped(access, id);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sct_weekly_reports WHERE id = ${id}::uuid FOR UPDATE`;
        const r = await tx.weeklyReport.findUniqueOrThrow({ where: { id } });
        if (input.expectedUpdatedAt && r.updatedAt.toISOString() !== new Date(input.expectedUpdatedAt).toISOString())
          throw new ConflictError(STALE);
        if (to === 'REVIEWED' && r.status === 'REVIEWED') throw new ConflictError('This report is already reviewed.');
        if (to === 'CLARIFICATION_REQUIRED' && r.status !== 'SUBMITTED')
          throw new ConflictError('Clarification can only be requested on a submitted report.');
        const now = new Date();
        const data: Prisma.WeeklyReportUpdateInput =
          to === 'REVIEWED'
            ? { status: to, reviewRemarks: input.remarks ?? null, reviewedById: access.userId, reviewedAt: now }
            : { status: to, clarificationRemarks: input.remarks ?? null, clarificationById: access.userId, clarificationAt: now };
        await tx.weeklyReport.update({ where: { id }, data });
        await auditService.log(
          {
            actorId: access.userId,
            action: to === 'REVIEWED' ? 'WEEKLY_REPORT_REVIEWED' : 'WEEKLY_REPORT_CLARIFICATION',
            entityType: ENTITY,
            entityId: id,
            oldValues: { status: r.status },
            newValues: { status: to, remarks: input.remarks ?? null },
            client,
          },
          tx,
        );
        const users = await officerUsers(tx, [r.officerId]);
        const userId = users.get(r.officerId);
        if (userId)
          await notify(
            {
              template: to === 'REVIEWED' ? 'WEEKLY_REPORT_REVIEWED' : 'WEEKLY_REPORT_CLARIFICATION',
              userIds: [userId],
              vars: { submittedOn: dayLabel(istDayOf(r.submittedAt)) },
              deepLink: { screen: 'WEEKLY_REPORT_DETAILS', params: { reportId: id } },
            },
            tx,
          );
      }),
    );
    return detailOf(await scoped(access, id));
  },
};

// ── Officer App (O8) ────────────────────────────────────────────────────────
export const weeklyReportsAppService = {
  /** O8.1 */
  async list(officerId: string, q: MyReportsQuery) {
    const where = { officerId };
    const [rows, total] = await Promise.all([
      prisma.weeklyReport.findMany({
        where,
        orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.weeklyReport.count({ where }),
    ]);
    const items = rows.map((r) => ({
      reportId: r.id,
      submittedAt: r.submittedAt,
      filesCount: r.fileKeys.length,
      coveredDistributorsCount: r.coveredDistributorIds.length,
      status: r.status,
      adminRemarks: adminRemarksOf(r),
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** O8.2 (own only). */
  async get(officerId: string, id: string, baseUrl: string) {
    const r = await prisma.weeklyReport.findUnique({ where: { id } });
    if (!r || r.officerId !== officerId) throw new NotFoundError('Weekly report');
    const [files, covered] = await Promise.all([taskFiles(r.fileKeys), coveredOf(r.coveredDistributorIds)]);
    return {
      reportId: r.id,
      submittedAt: r.submittedAt,
      status: r.status,
      files: files.map((f) => ({ ...f, url: signedDownloadUrl(f.fileKey, baseUrl) })),
      additionalInformation: r.additionalInfo,
      coveredDistributors: covered.map((d) => ({ id: d.id, firmName: d.businessName })),
      adminRemarks: adminRemarksOf(r),
      reviewedAt: r.reviewedAt,
      clarificationAt: r.clarificationAt,
    };
  },

  /**
   * O8.3: covered Distributors = the officer's live distributors now; the administrators are alerted. A repeat with the
   * same Idempotency-Key returns the first result.
   */
  async submit(access: AccessContext, officerId: string, input: SubmitReportInput, key: string | undefined) {
    const sent = { fileKeys: input.fileKeys, additionalInformation: input.additionalInformation ?? null };
    const result = (r: { id: string; status: WeeklyReportStatus; submittedAt: Date; coveredDistributorIds: string[] }) => ({
      reportId: r.id,
      status: r.status,
      submittedAt: r.submittedAt,
      coveredDistributorsCount: r.coveredDistributorIds.length,
    });
    const repeat = async () => {
      if (!key) return null;
      const r = await prisma.weeklyReport.findUnique({ where: { officerId_idempotencyKey: { officerId, idempotencyKey: key } } });
      if (!r) return null;
      assertSameSubmission({ fileKeys: r.fileKeys, additionalInformation: r.additionalInfo }, sent);
      return result(r);
    };
    const before = await repeat();
    if (before) return before;
    try {
      return await afterCommitPushes(() =>
        prisma.$transaction(async (tx) => {
          const id = randomUUID();
          await filesService.attach(access, input.fileKeys, ['WEEKLY_REPORT_DOC'], { type: WEEKLY_REPORT_FILE_REF, id }, tx);
          const covered = await tx.distributorProfile.findMany({
            where: { officerId, deletedAt: null },
            select: { id: true },
            orderBy: { id: 'asc' },
          });
          const r = await tx.weeklyReport.create({
            data: {
              id,
              officerId,
              fileKeys: input.fileKeys,
              additionalInfo: input.additionalInformation ?? null,
              coveredDistributorIds: covered.map((d) => d.id),
              idempotencyKey: key ?? null,
            },
          });
          const o = await tx.officerProfile.findUniqueOrThrow({
            where: { id: officerId },
            select: { firstName: true, lastName: true, createdById: true },
          });
          const admins = await recipients(['weekly_reports:list', 'weekly_reports:view'], tx, { ownerId: o.createdById });
          if (admins.length)
            await notify(
              {
                template: 'WEEKLY_REPORT_SUBMITTED_ADMIN',
                userIds: admins,
                vars: { officerName: fullName(o) },
                deepLink: { screen: 'WEEKLY_REPORT', params: { reportId: id } },
              },
              tx,
            );
          return result(r);
        }),
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        const again = await repeat();
        if (again) return again;
      }
      throw e;
    }
  },
};
