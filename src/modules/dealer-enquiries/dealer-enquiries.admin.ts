import type { DealerEnquiryStatus, Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, ForbiddenError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { istDateTime, sendExport } from '../commerce/commerce.export';
import { fullName, people, personOf } from '../farmers/farmers.shared';
import { addDays, istStart } from '../field-work/field.shared';
import { assertFieldExportSize, notFound, yesNo } from '../field-work/visits.shared';
import { selfAndDescendants } from '../profiles/profiles.shared';
import { DEALER_ENTITY, DEALER_NOT_FOUND, DealerAudit, NEXT_STATUSES, STATUS_LABEL } from './dealer-enquiries.shared';
import type { DealerEnquiriesExportQuery, DealerEnquiriesQuery, StatusInput } from './dealer-enquiries.validator';

/**
 * Dealer Enquiries in the Admin Panel (step 19, §6.8). OWN scope of `dealer_enquiries` = the farmer was created by the
 * caller (deleted farmers included). Admin Remarks never reach the app; a status change has no side effect (P13).
 */
const STALE = 'This enquiry was changed by someone else. Reload it and try again.';
const NEAREST_LABEL = { WITHIN_50_KM: 'Within 50 km', MORE_THAN_50_KM: 'More than 50 km' } as const;
const contains = (s: string) => ({ contains: s, mode: 'insensitive' as const });

const include = {
  farmer: { select: { id: true, code: true, firstName: true, lastName: true, deletedAt: true, createdById: true } },
  village: { select: { id: true, name: true } },
  taluka: { select: { id: true, name: true } },
  district: { select: { id: true, name: true } },
} satisfies Prisma.DealerEnquiryInclude;
type Row = Prisma.DealerEnquiryGetPayload<{ include: typeof include }>;

function scopeWhere(access: AccessContext, key: string): Prisma.DealerEnquiryWhereInput | undefined {
  const scope = access.scopeOf(key);
  if (!scope) throw new ForbiddenError(`Missing permission: ${key}`);
  return scope === 'ALL' ? undefined : { farmer: { createdById: access.userId } };
}

const dto = (r: Row) => ({
  id: r.id,
  enquiryNo: r.enquiryNo,
  submittedAt: r.submittedAt,
  status: r.status,
  applicant: { name: r.applicantName, mobile: r.mobile },
  district: r.district,
  taluka: r.taluka,
  village: r.village,
  farmer: { id: r.farmer.id, code: r.farmer.code, name: fullName(r.farmer), deleted: !!r.farmer.deletedAt },
  answers: {
    existingSctUser: r.existingSctUser,
    farmerLicense: r.farmerLicense,
    krushisevaLicense: r.krushisevaLicense,
    nearestDistributor: r.nearestDistributor,
  },
  adminRemarks: r.adminRemarks,
  statusChangedAt: r.statusChangedAt,
  updatedAt: r.updatedAt,
});

async function listWhere(access: AccessContext, key: string, q: DealerEnquiriesQuery | DealerEnquiriesExportQuery) {
  const and: Prisma.DealerEnquiryWhereInput[] = [];
  const scope = scopeWhere(access, key);
  if (scope) and.push(scope);
  if (q.status) and.push({ status: { in: q.status } });
  if (q.existingSctUser) and.push({ existingSctUser: q.existingSctUser === 'YES' });
  if (q.farmerLicense) and.push({ farmerLicense: q.farmerLicense === 'YES' });
  if (q.krushisevaLicense) and.push({ krushisevaLicense: q.krushisevaLicense === 'YES' });
  if (q.nearestDistributor) and.push({ nearestDistributor: q.nearestDistributor });
  if (q.locationId) {
    const ids = await selfAndDescendants(q.locationId);
    and.push({ OR: [{ districtId: { in: ids } }, { talukaId: { in: ids } }, { villageId: { in: ids } }] });
  }
  if (q.from || q.to)
    and.push({ submittedAt: { ...(q.from ? { gte: istStart(q.from) } : {}), ...(q.to ? { lt: istStart(addDays(q.to, 1)) } : {}) } });
  if (q.search)
    and.push({ OR: [{ enquiryNo: contains(q.search) }, { applicantName: contains(q.search) }, { mobile: { contains: q.search } }] });
  return { AND: and };
}
const order = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.DealerEnquiryOrderByWithRelationInput[] =>
  q.sortBy === 'statusChangedAt'
    ? [{ statusChangedAt: q.sortOrder }, { id: 'desc' }]
    : [{ submittedAt: q.sortOrder }, { enquiryNo: q.sortOrder }, { id: 'desc' }];

async function findScoped(access: AccessContext, key: string, id: string) {
  const scope = scopeWhere(access, key);
  const r = await prisma.dealerEnquiry.findFirst({ where: { id, ...(scope ? { AND: [scope] } : {}) }, include });
  if (!r) throw notFound(DEALER_NOT_FOUND);
  return r;
}

async function detailOf(access: AccessContext, r: Row, key = 'dealer_enquiries:view') {
  const scope = scopeWhere(access, access.scopeOf(key) ? key : 'dealer_enquiries:edit');
  const [events, previous] = await Promise.all([
    prisma.dealerEnquiryEvent.findMany({ where: { enquiryId: r.id }, orderBy: [{ at: 'asc' }, { id: 'asc' }] }),
    prisma.dealerEnquiry.findMany({
      where: { mobile: r.mobile, id: { not: r.id }, ...(scope ? { AND: [scope] } : {}) },
      select: { id: true, enquiryNo: true, status: true, submittedAt: true },
      orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }],
    }),
  ]);
  const actors = await people(events.map((e) => (e.actorKind === 'ADMIN' ? e.actorId : null)));
  return {
    ...dto(r),
    history: events.map((e) => ({
      id: e.id,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      remarks: e.remarks,
      actorKind: e.actorKind,
      actor: e.actorKind === 'ADMIN' ? personOf(actors, e.actorId) : null,
      at: e.at,
    })),
    allowedStatuses: NEXT_STATUSES[r.status],
    previous,
  };
}

export const dealerEnquiriesAdminService = {
  async counts(access: AccessContext) {
    const scope = scopeWhere(access, 'dealer_enquiries:list');
    const groups = await prisma.dealerEnquiry.groupBy({ by: ['status'], where: scope ?? {}, _count: { _all: true } });
    const out = { NEW: 0, UNDER_REVIEW: 0, CONTACTED: 0, APPROVED: 0, REJECTED: 0, total: 0 } as Record<DealerEnquiryStatus, number> & {
      total: number;
    };
    for (const g of groups) {
      out[g.status] = g._count._all;
      out.total += g._count._all;
    }
    return out;
  },

  async list(access: AccessContext, q: DealerEnquiriesQuery) {
    const where = await listWhere(access, 'dealer_enquiries:list', q);
    const [rows, total] = await Promise.all([
      prisma.dealerEnquiry.findMany({ where, include, orderBy: order(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.dealerEnquiry.count({ where }),
    ]);
    return paginated(rows.map(dto), total, q.page, q.limit);
  },

  async export(access: AccessContext, q: DealerEnquiriesExportQuery, res: Response) {
    const where = await listWhere(access, 'dealer_enquiries:export', q);
    assertFieldExportSize(await prisma.dealerEnquiry.count({ where }));
    const rows = (await prisma.dealerEnquiry.findMany({ where, include, orderBy: order(q) })).map(dto);
    await sendExport(
      res,
      q.format,
      'dealer-enquiries',
      [
        'Enquiry ID',
        'Submitted (IST)',
        'Status',
        'Status changed (IST)',
        'Applicant',
        'Mobile',
        'Village',
        'Taluka',
        'District',
        'Existing SCT user',
        'Farmer License',
        'KrushiSeva License',
        'Nearest distributor',
        'Farmer ID',
        'Admin Remarks',
      ],
      rows.map((r) => [
        r.enquiryNo,
        istDateTime(r.submittedAt),
        STATUS_LABEL[r.status],
        istDateTime(r.statusChangedAt),
        r.applicant.name,
        r.applicant.mobile,
        r.village?.name ?? '',
        r.taluka?.name ?? '',
        r.district?.name ?? '',
        yesNo(r.answers.existingSctUser),
        yesNo(r.answers.farmerLicense),
        yesNo(r.answers.krushisevaLicense),
        NEAREST_LABEL[r.answers.nearestDistributor],
        r.farmer.code,
        r.adminRemarks ?? '',
      ]),
    );
  },

  async get(access: AccessContext, id: string) {
    return detailOf(access, await findScoped(access, 'dealer_enquiries:view', id));
  },

  /** Update Status and / or Admin Remarks (dealer_enquiries:edit +OWN). Remarks stay editable on final enquiries. */
  async setStatus(access: AccessContext, id: string, input: StatusInput, client: ClientInfo) {
    await findScoped(access, 'dealer_enquiries:edit', id);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_dealer_enquiries WHERE id = ${id}::uuid FOR UPDATE`;
      const e = await tx.dealerEnquiry.findUniqueOrThrow({ where: { id } });
      if (input.expectedUpdatedAt && e.updatedAt.toISOString() !== new Date(input.expectedUpdatedAt).toISOString())
        throw new ConflictError(STALE);
      const remarks = input.remarks === undefined ? e.adminRemarks : input.remarks || null;
      const now = new Date();
      if (input.status !== e.status) {
        if (!NEXT_STATUSES[e.status].includes(input.status))
          throw new ConflictError(`An enquiry that is ${STATUS_LABEL[e.status]} cannot be moved to ${STATUS_LABEL[input.status]}.`);
        await tx.dealerEnquiry.update({
          where: { id },
          data: { status: input.status, adminRemarks: remarks, statusChangedAt: now, statusChangedById: access.userId },
        });
        await tx.dealerEnquiryEvent.create({
          data: {
            enquiryId: id,
            fromStatus: e.status,
            toStatus: input.status,
            remarks: input.remarks || null,
            actorKind: 'ADMIN',
            actorId: access.userId,
            at: now,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: DealerAudit.STATUS_CHANGED,
            entityType: DEALER_ENTITY,
            entityId: id,
            oldValues: { status: e.status, adminRemarks: e.adminRemarks },
            newValues: { status: input.status, adminRemarks: remarks },
            client,
          },
          tx,
        );
        return;
      }
      if (remarks === e.adminRemarks) return;
      await tx.dealerEnquiry.update({ where: { id }, data: { adminRemarks: remarks } });
      await auditService.log(
        {
          actorId: access.userId,
          action: DealerAudit.REMARKS_UPDATED,
          entityType: DEALER_ENTITY,
          entityId: id,
          oldValues: { adminRemarks: e.adminRemarks },
          newValues: { adminRemarks: remarks },
          client,
        },
        tx,
      );
    });
    return detailOf(access, await prisma.dealerEnquiry.findUniqueOrThrow({ where: { id }, include }), 'dealer_enquiries:view');
  },
};
