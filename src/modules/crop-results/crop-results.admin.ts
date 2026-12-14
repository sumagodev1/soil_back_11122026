import type { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { istDateTime, sendExport } from '../commerce/commerce.export';
import { addDays, istStart } from '../field-work/field.shared';
import { assertFieldExportSize, farmerRefs, farmerRefSelect, notFound } from '../field-work/visits.shared';
import { selfAndDescendants } from '../profiles/profiles.shared';
import {
  CROP_RESULT_NOT_FOUND,
  monitoringDistributor,
  monitoringDistributorSelect,
  monitoringOfficer,
  monitoringOfficerSelect,
  plantationLabel,
} from './crop-results.shared';
import type { CropResultsExportQuery, CropResultsQuery } from './crop-results.validator';

/**
 * Crop Results in the Admin Panel (step 19, §6.7): read-only. OWN scope of `crop_results` = the farmer was created by
 * the caller. Submissions deleted by the farmer stay listed (flagged); results of deleted farmer records are not shown.
 */
const FOR_FARMER_LIMIT = 100;
const contains = (s: string) => ({ contains: s, mode: 'insensitive' as const });

const include = {
  farmer: {
    select: {
      ...farmerRefSelect,
      createdById: true,
      officer: { select: monitoringOfficerSelect },
      distributor: { select: monitoringDistributorSelect },
    },
  },
  crop: { select: { id: true, name: true } },
  plantation: {
    select: {
      id: true,
      plantationDate: true,
      deletedAt: true,
      variety: { select: { name: true } },
      varietyText: true,
      crop: { select: { name: true } },
      farm: { select: { name: true } },
    },
  },
} satisfies Prisma.CropResultInclude;
type Row = Prisma.CropResultGetPayload<{ include: typeof include }>;

function farmerScope(access: AccessContext, key: string): Prisma.FarmerProfileWhereInput {
  const scope = access.scopeOf(key);
  if (!scope) throw new ForbiddenError(`Missing permission: ${key}`);
  return scope === 'ALL' ? { deletedAt: null } : { deletedAt: null, createdById: access.userId };
}

const livePlantation = (r: Row) => (r.plantation && !r.plantation.deletedAt ? r.plantation : null);

async function dtos(rows: Row[]) {
  const ref = await farmerRefs(rows.map((r) => r.farmer));
  return rows.map((r) => {
    const p = livePlantation(r);
    return {
      id: r.id,
      submittedAt: r.submittedAt,
      farmer: ref(r.farmer),
      officer: monitoringOfficer(r.farmer.officer),
      distributor: monitoringDistributor(r.farmer.distributor),
      crop: r.crop,
      otherCropName: r.otherCropName,
      plantation: p ? { id: p.id, label: plantationLabel(p.crop.name, p.farm.name, p.plantationDate) } : null,
      photoCount: r.photoKeys.length,
      thumbnailKey: r.photoKeys[0] ?? '',
      productCount: r.productIds.length,
      deletedByFarmerAt: r.deletedByFarmerAt,
    };
  });
}

async function listWhere(access: AccessContext, key: string, q: CropResultsQuery | CropResultsExportQuery) {
  const farmer: Prisma.FarmerProfileWhereInput[] = [farmerScope(access, key)];
  const and: Prisma.CropResultWhereInput[] = [];
  if (q.cropId === 'OTHER') and.push({ plantationId: null });
  else if (q.cropId) and.push({ cropId: q.cropId });
  if (q.locationId) farmer.push({ villageId: { in: await selfAndDescendants(q.locationId) } });
  if (q.officerId === 'none') farmer.push({ officerId: null });
  else if (q.officerId) farmer.push({ officerId: q.officerId });
  if (q.distributorId === 'none') farmer.push({ distributorId: null });
  else if (q.distributorId) farmer.push({ distributorId: q.distributorId });
  if (q.productId) and.push({ productIds: { has: q.productId } });
  if (q.deleted === 'exclude') and.push({ deletedByFarmerAt: null });
  else if (q.deleted === 'only') and.push({ deletedByFarmerAt: { not: null } });
  if (q.from || q.to)
    and.push({ submittedAt: { ...(q.from ? { gte: istStart(q.from) } : {}), ...(q.to ? { lt: istStart(addDays(q.to, 1)) } : {}) } });
  if (q.search)
    and.push({
      OR: [
        { otherCropName: contains(q.search) },
        {
          farmer: {
            OR: [
              { firstName: contains(q.search) },
              { lastName: contains(q.search) },
              { code: contains(q.search) },
              { mobile: { contains: q.search } },
            ],
          },
        },
      ],
    });
  and.push({ farmer: { AND: farmer } });
  return { AND: and };
}
const order = (q: { sortOrder: 'asc' | 'desc' }): Prisma.CropResultOrderByWithRelationInput[] => [
  { submittedAt: q.sortOrder },
  { id: 'desc' },
];

export const cropResultsAdminService = {
  /** Crops for the filter: active crops plus any crop already used by a submission, by name ('OTHER' = Other Crop). */
  async options() {
    const used = await prisma.cropResult.findMany({ where: { cropId: { not: null } }, distinct: ['cropId'], select: { cropId: true } });
    const crops = await prisma.crop.findMany({
      where: { OR: [{ isActive: true }, { id: { in: used.map((u) => u.cropId!) } }] },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return { crops };
  },

  async list(access: AccessContext, q: CropResultsQuery) {
    const where = await listWhere(access, 'crop_results:list', q);
    const [rows, total] = await Promise.all([
      prisma.cropResult.findMany({ where, include, orderBy: order(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.cropResult.count({ where }),
    ]);
    return paginated(await dtos(rows), total, q.page, q.limit);
  },

  async export(access: AccessContext, q: CropResultsExportQuery, res: Response) {
    const where = await listWhere(access, 'crop_results:export', q);
    assertFieldExportSize(await prisma.cropResult.count({ where }));
    const rows = await prisma.cropResult.findMany({ where, include, orderBy: order(q) });
    const out = await dtos(rows);
    const productIds = [...new Set(rows.flatMap((r) => r.productIds))];
    const products = productIds.length
      ? await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true } })
      : [];
    const nameOf = new Map(products.map((p) => [p.id, p.name]));
    await sendExport(
      res,
      q.format,
      'crop-results',
      [
        'Submitted (IST)',
        'Farmer ID',
        'Name',
        'Mobile',
        'Village path',
        'Officer',
        'Distributor',
        'Crop / Other crop',
        'Plantation',
        'Photos (count)',
        'Products (names)',
        'Description',
        'Deleted by farmer (IST)',
      ],
      out.map((r, i) => [
        istDateTime(r.submittedAt),
        r.farmer.code,
        r.farmer.name,
        r.farmer.mobile,
        r.farmer.villagePath,
        r.officer ? `${r.officer.name} (${r.officer.code})` : '',
        r.distributor ? `${r.distributor.businessName} (${r.distributor.code})` : '',
        r.crop?.name ?? (r.otherCropName ? `Other: ${r.otherCropName}` : ''),
        r.plantation?.label ?? '',
        r.photoCount,
        rows[i]!.productIds.map((id) => nameOf.get(id) ?? '')
          .filter(Boolean)
          .join(', '),
        rows[i]!.description ?? '',
        istDateTime(r.deletedByFarmerAt),
      ]),
    );
  },

  async get(access: AccessContext, id: string) {
    const r = await prisma.cropResult.findFirst({ where: { id, farmer: farmerScope(access, 'crop_results:view') }, include });
    if (!r) throw notFound(CROP_RESULT_NOT_FOUND);
    const [base] = await dtos([r]);
    const products = r.productIds.length
      ? await prisma.product.findMany({ where: { id: { in: r.productIds } }, select: { id: true, name: true } })
      : [];
    const byId = new Map(products.map((p) => [p.id, p]));
    const p = livePlantation(r);
    return {
      ...base!,
      photoKeys: r.photoKeys,
      products: r.productIds.map((pid) => byId.get(pid)).filter((x): x is NonNullable<typeof x> => !!x),
      description: r.description,
      plantationInfo: p
        ? {
            id: p.id,
            cropName: p.crop.name,
            variety: p.variety?.name ?? p.varietyText ?? null,
            farmName: p.farm.name,
            plantationDate: p.plantationDate.toISOString().slice(0, 10),
          }
        : null,
    };
  },

  /** GET /farmers/:id/crop-results: farmers:view (+OWN) and crop_results:list (+OWN); deleted ones flagged; ≤ 100. */
  async forFarmer(access: AccessContext, farmerId: string) {
    const f = await prisma.farmerProfile.findFirst({ where: { id: farmerId, deletedAt: null }, select: { createdById: true } });
    if (!f) throw new NotFoundError('Farmer');
    assertOwnership(access, 'farmers:view', f.createdById);
    assertOwnership(access, 'crop_results:list', f.createdById);
    const rows = await prisma.cropResult.findMany({
      where: { farmerId },
      include,
      orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }],
      take: FOR_FARMER_LIMIT,
    });
    return dtos(rows);
  },
};
