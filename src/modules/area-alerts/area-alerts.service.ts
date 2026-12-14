import type { AreaAlertReviewStatus, AreaAlertType, Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, ForbiddenError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { istDateTime, sendExport } from '../commerce/commerce.export';
import { fullName, people, personOf } from '../farmers/farmers.shared';
import { addDays, istStart, villageRefs } from '../field-work/field.shared';
import { assertFieldExportSize, notFound } from '../field-work/visits.shared';
import { selfAndDescendants } from '../profiles/profiles.shared';
import type { AreaAlertsExportQuery, AreaAlertsQuery, ReviewInput } from './area-alerts.validator';

/**
 * Area Alerts (step 19, DA13): list, counts, detail, export and Review. OWN scope of `area_alerts` = the alert's
 * Distributor or (Cross-Area) its other Distributor was created by the caller. Reviewing never changes the sale.
 */
export const AREA_ALERT_ENTITY = 'area_alert';
export const AreaAlertAudit = { REVIEWED: 'AREA_ALERT_REVIEWED' } as const;
export const TYPE_LABEL: Record<AreaAlertType, string> = {
  OUTSIDE_AREA: 'Outside Area',
  AREA_NOT_VERIFIED: 'Area Not Verified',
  CROSS_AREA: 'Cross-Area Sales',
};
const REVIEW_LABEL: Record<AreaAlertReviewStatus, string> = { NEW: 'New', REVIEWED: 'Reviewed' };
const NOT_FOUND = 'Area alert not found.';
const STALE = 'This alert was changed by someone else. Reload it and try again.';
const contains = (s: string) => ({ contains: s, mode: 'insensitive' as const });

const distSelect = {
  id: true,
  code: true,
  businessName: true,
  ownerName: true,
  createdById: true,
  tier: { select: { id: true, name: true } },
} satisfies Prisma.DistributorProfileSelect;
const saleSelect = {
  id: true,
  saleNo: true,
  confirmedAt: true,
  totalAmount: true,
  areaResult: true,
  farmerVillageId: true,
  distributor: { select: distSelect },
  farmer: { select: { id: true, code: true, firstName: true, lastName: true } },
  invoices: {
    select: { id: true, billNo: true, state: true },
    orderBy: [{ state: 'asc' }, { issuedAt: 'desc' }, { id: 'asc' }],
    take: 1,
  },
} satisfies Prisma.FarmerSaleSelect;
const include = {
  sale: { select: saleSelect },
  relatedSale: { select: saleSelect },
} satisfies Prisma.AreaAlertInclude;
type Row = Prisma.AreaAlertGetPayload<{ include: typeof include }>;
type SaleRow = Row['sale'];

/** OWN filter: either Distributor of the alert was created by the caller. */
function scopeWhere(access: AccessContext, key: string): Prisma.AreaAlertWhereInput | undefined {
  const scope = access.scopeOf(key);
  if (!scope) throw new ForbiddenError(`Missing permission: ${key}`);
  return scope === 'ALL'
    ? undefined
    : { OR: [{ distributor: { createdById: access.userId } }, { relatedDistributor: { createdById: access.userId } }] };
}
const ownsAlert = (
  access: AccessContext,
  key: string,
  a: { distributor: { createdById: string | null }; relatedCreatedById: string | null },
) => {
  const scope = access.scopeOf(key);
  return scope === 'ALL' || (scope === 'OWN' && (a.distributor.createdById === access.userId || a.relatedCreatedById === access.userId));
};

const distRef = (d: SaleRow['distributor']) => ({
  id: d.id,
  code: d.code,
  businessName: d.businessName,
  ownerName: d.ownerName,
  tier: d.tier,
});

async function dtos(rows: Row[]) {
  const sales = rows.flatMap((r) => (r.relatedSale ? [r.sale, r.relatedSale] : [r.sale]));
  const ownerIds = [...new Set(rows.flatMap((r) => r.areaOwnerIds))];
  const [villages, by, owners] = await Promise.all([
    villageRefs(sales.map((s) => s.farmerVillageId)),
    people(rows.map((r) => r.reviewedById)),
    ownerIds.length
      ? prisma.distributorProfile.findMany({ where: { id: { in: ownerIds } }, select: { id: true, code: true, businessName: true } })
      : Promise.resolve([]),
  ]);
  const ownerOf = new Map(owners.map((o) => [o.id, o]));
  const saleDto = (s: SaleRow) => {
    const v = villages.get(s.farmerVillageId);
    const inv = s.invoices[0];
    return {
      saleId: s.id,
      saleNo: s.saleNo,
      saleAt: s.confirmedAt,
      amount: Number(s.totalAmount),
      areaResult: s.areaResult,
      distributor: distRef(s.distributor),
      farmer: { id: s.farmer.id, code: s.farmer.code, name: fullName(s.farmer) },
      village: v ? { id: v.id, name: v.name, path: v.path } : null,
      invoice: inv ? { id: inv.id, billNo: inv.billNo, state: inv.state } : null,
    };
  };
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    reviewStatus: r.reviewStatus,
    remarks: r.remarks,
    reviewedAt: r.reviewedAt,
    reviewedBy: personOf(by, r.reviewedById),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    sale: saleDto(r.sale),
    areaAssignedTo: r.areaOwnerIds
      .map((id) => ownerOf.get(id))
      .filter((o): o is NonNullable<typeof o> => !!o)
      .sort((a, b) => a.businessName.localeCompare(b.businessName) || a.code.localeCompare(b.code)),
    relatedSale: r.relatedSale ? saleDto(r.relatedSale) : null,
  }));
}
type AlertDto = Awaited<ReturnType<typeof dtos>>[number];

async function listWhere(access: AccessContext, key: string, q: AreaAlertsQuery | AreaAlertsExportQuery) {
  const and: Prisma.AreaAlertWhereInput[] = [];
  const scope = scopeWhere(access, key);
  if (scope) and.push(scope);
  if (q.type) and.push({ type: { in: q.type } });
  if (q.reviewStatus) and.push({ reviewStatus: q.reviewStatus });
  if (q.distributorId) and.push({ OR: [{ distributorId: q.distributorId }, { relatedDistributorId: q.distributorId }] });
  if (q.tierId) and.push({ OR: [{ distributor: { tierId: q.tierId } }, { relatedDistributor: { tierId: q.tierId } }] });
  if (q.locationId) {
    const ids = await selfAndDescendants(q.locationId);
    and.push({ OR: [{ sale: { farmerVillageId: { in: ids } } }, { relatedSale: { farmerVillageId: { in: ids } } }] });
  }
  if (q.from || q.to)
    and.push({ saleAt: { ...(q.from ? { gte: istStart(q.from) } : {}), ...(q.to ? { lt: istStart(addDays(q.to, 1)) } : {}) } });
  if (q.search) {
    const s = q.search;
    const sale: Prisma.FarmerSaleWhereInput = {
      OR: [
        { saleNo: contains(s) },
        { invoices: { some: { billNo: contains(s) } } },
        { distributor: { OR: [{ businessName: contains(s) }, { ownerName: contains(s) }, { code: contains(s) }] } },
        { farmer: { OR: [{ firstName: contains(s) }, { lastName: contains(s) }, { code: contains(s) }] } },
      ],
    };
    and.push({ OR: [{ sale }, { relatedSale: sale }] });
  }
  return { AND: and };
}
const order = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.AreaAlertOrderByWithRelationInput[] =>
  q.sortBy === 'createdAt'
    ? [{ createdAt: q.sortOrder }, { id: 'desc' }]
    : [{ saleAt: q.sortOrder }, { createdAt: q.sortOrder }, { id: 'desc' }];

/** The alert within the caller's `key` scope, or 404. */
async function findScoped(access: AccessContext, key: string, id: string) {
  const scope = scopeWhere(access, key);
  const r = await prisma.areaAlert.findFirst({ where: { id, ...(scope ? { AND: [scope] } : {}) }, include });
  if (!r) throw notFound(NOT_FOUND);
  return r;
}

async function detailOf(access: AccessContext, r: Row) {
  const [base] = await dtos([r]);
  const saleIds = [r.saleId, ...(r.relatedSaleId ? [r.relatedSaleId] : [])];
  const scope = scopeWhere(access, 'area_alerts:view');
  const linked = await prisma.areaAlert.findMany({
    where: {
      id: { not: r.id },
      OR: [{ saleId: { in: saleIds } }, { relatedSaleId: { in: saleIds } }],
      ...(scope ? { AND: [scope] } : {}),
    },
    select: { id: true, type: true, reviewStatus: true, saleAt: true, sale: { select: { saleNo: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  return {
    ...base!,
    linkedAlerts: linked.map((l) => ({ id: l.id, type: l.type, reviewStatus: l.reviewStatus, saleNo: l.sale.saleNo, saleAt: l.saleAt })),
  };
}

const distText = (d: AlertDto['sale']['distributor']) => `${d.code} – ${d.businessName}${d.tier ? ` (${d.tier.name})` : ''}`;

export const areaAlertsService = {
  async counts(access: AccessContext) {
    const scope = scopeWhere(access, 'area_alerts:list');
    const groups = await prisma.areaAlert.groupBy({
      by: ['type', 'reviewStatus'],
      where: scope ?? {},
      _count: { _all: true },
    });
    const byType = Object.fromEntries(
      (['OUTSIDE_AREA', 'AREA_NOT_VERIFIED', 'CROSS_AREA'] as const).map((t) => [t, { new: 0, total: 0 }]),
    ) as Record<AreaAlertType, { new: number; total: number }>;
    let fresh = 0;
    let reviewed = 0;
    for (const g of groups) {
      const n = g._count._all;
      byType[g.type].total += n;
      if (g.reviewStatus === 'NEW') {
        byType[g.type].new += n;
        fresh += n;
      } else reviewed += n;
    }
    return { new: fresh, reviewed, byType };
  },

  async list(access: AccessContext, q: AreaAlertsQuery) {
    const where = await listWhere(access, 'area_alerts:list', q);
    const [rows, total] = await Promise.all([
      prisma.areaAlert.findMany({ where, include, orderBy: order(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.areaAlert.count({ where }),
    ]);
    return paginated(await dtos(rows), total, q.page, q.limit);
  },

  async export(access: AccessContext, q: AreaAlertsExportQuery, res: Response) {
    const where = await listWhere(access, 'area_alerts:export', q);
    assertFieldExportSize(await prisma.areaAlert.count({ where }));
    const rows = await dtos(await prisma.areaAlert.findMany({ where, include, orderBy: order(q) }));
    await sendExport(
      res,
      q.format,
      'area-alerts',
      [
        'Alert type',
        'Review status',
        'Sale date (IST)',
        'Distributor (code, name, tier)',
        'Farmer (code, name)',
        'Farmer village',
        'Area assigned to',
        'Sale no',
        'Bill no',
        'Amount',
        'Related distributor',
        'Related sale no',
        'Related bill no',
        'Related amount',
        'Related sale date',
        'Remarks',
        'Reviewed by',
        'Reviewed at',
      ],
      rows.map((r) => [
        TYPE_LABEL[r.type],
        REVIEW_LABEL[r.reviewStatus],
        istDateTime(r.sale.saleAt),
        distText(r.sale.distributor),
        `${r.sale.farmer.code} – ${r.sale.farmer.name}`,
        r.sale.village?.path ?? '',
        r.areaAssignedTo.map((o) => `${o.businessName} (${o.code})`).join('; '),
        r.sale.saleNo,
        r.sale.invoice?.billNo ?? '',
        r.sale.amount.toFixed(2),
        r.relatedSale ? distText(r.relatedSale.distributor) : '',
        r.relatedSale?.saleNo ?? '',
        r.relatedSale?.invoice?.billNo ?? '',
        r.relatedSale ? r.relatedSale.amount.toFixed(2) : '',
        r.relatedSale ? istDateTime(r.relatedSale.saleAt) : '',
        r.remarks ?? '',
        r.reviewedBy?.name ?? '',
        istDateTime(r.reviewedAt),
      ]),
    );
  },

  async get(access: AccessContext, id: string) {
    return detailOf(access, await findScoped(access, 'area_alerts:view', id));
  },

  /** Review (area_alerts:approve, within the view scope; an OWN approve also needs an own alert). */
  async review(access: AccessContext, id: string, input: ReviewInput, client: ClientInfo) {
    const found = await findScoped(access, 'area_alerts:view', id);
    const relatedCreatedById = found.relatedSale?.distributor.createdById ?? null;
    if (!ownsAlert(access, 'area_alerts:approve', { distributor: found.sale.distributor, relatedCreatedById }))
      throw new ForbiddenError('Your "area_alerts:approve" permission only covers records you own');
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_area_alerts WHERE id = ${id}::uuid FOR UPDATE`;
      const a = await tx.areaAlert.findUniqueOrThrow({ where: { id } });
      if (input.expectedUpdatedAt && a.updatedAt.toISOString() !== new Date(input.expectedUpdatedAt).toISOString())
        throw new ConflictError(STALE);
      const remarks = input.remarks === undefined ? a.remarks : input.remarks || null;
      const remarksChanged = remarks !== a.remarks;
      const statusChanged = input.reviewStatus !== a.reviewStatus;
      if (!statusChanged && !remarksChanged) return;
      const now = new Date();
      const review =
        input.reviewStatus === 'REVIEWED' ? { reviewedById: access.userId, reviewedAt: now } : { reviewedById: null, reviewedAt: null };
      await tx.areaAlert.update({ where: { id }, data: { reviewStatus: input.reviewStatus, remarks, ...review } });
      await auditService.log(
        {
          actorId: access.userId,
          action: AreaAlertAudit.REVIEWED,
          entityType: AREA_ALERT_ENTITY,
          entityId: id,
          oldValues: { reviewStatus: a.reviewStatus, remarks: a.remarks },
          newValues: { reviewStatus: input.reviewStatus, remarks },
          client,
        },
        tx,
      );
    });
    return detailOf(access, await findScoped(access, 'area_alerts:view', id));
  },
};
