import { randomUUID } from 'node:crypto';
import type { FarmerDocument, FarmerDocumentType } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { DOCUMENT_FILE_REF, ENTITY, FarmerAudit } from '../farmers/farmers.shared';
import { filesService, signedDownloadUrl } from '../files/files.service';
import { todayIst } from '../profiles/profiles.shared';
import type { OwnFarmer } from './farmer-app.service';
import { asDate, day, fileKeyIssues, VIA } from './profile.shared';
import type { FarmPhotosInput, PageQuery, ProductBillInput, SoilReportInput } from './profile.validator';

/**
 * Farmer App My Documents (F2.12–F2.18): soil reports, purchased product bills and farm & crop photos. Reuses
 * sct_farmer_documents (one row per file); one app upload = one batch (batchId) sharing createdAt. Files are attached
 * with refType farmer_document / refId = the farmer id, so the farmer and the admins (farmers:view) can open them.
 * A farmer "delete" only hides rows (hiddenByFarmerAt); files are kept and admins still see them.
 */
export const DOCUMENT_HIDDEN = 'FARMER_DOCUMENT_HIDDEN';
/** Farm & crop photos list cap (not paged). */
const PHOTO_CAP = 2000;

const visible = (farmerId: string, type: FarmerDocumentType) => ({ farmerId, type, hiddenByFarmerAt: null });

/** farmId / plantationId must be the caller's live farm / plantation; plantation alone → its farm. */
async function linkIssues(farmerId: string, farmId: string | null | undefined, plantationId: string | null | undefined) {
  const issues: ErrorDetail[] = [];
  const [farm, plantation] = await Promise.all([
    farmId ? prisma.farm.findFirst({ where: { id: farmId, farmerId, deletedAt: null }, select: { id: true } }) : null,
    plantationId
      ? prisma.plantation.findFirst({ where: { id: plantationId, farmerId, deletedAt: null }, select: { id: true, farmId: true } })
      : null,
  ]);
  if (farmId && !farm) issues.push({ field: 'body.farmId', message: 'Choose one of your farms.' });
  if (plantationId && !plantation) issues.push({ field: 'body.plantationId', message: 'Choose one of your plantations.' });
  else if (farmId && farm && plantation && plantation.farmId !== farmId)
    issues.push({ field: 'body.plantationId', message: 'This plantation is not on the selected farm.' });
  return { issues, farmId: farmId ?? plantation?.farmId ?? null, plantationId: plantationId ?? null };
}

/** Writes one batch (one row per file) with one createdAt and one batchId, attaches the files and audits it. */
async function addBatch(
  access: AccessContext,
  me: OwnFarmer,
  type: FarmerDocumentType,
  fileKeys: string[],
  extra: Partial<Pick<FarmerDocument, 'reportDate' | 'labName' | 'purchaseDate' | 'farmId' | 'plantationId' | 'productIds'>>,
  client: ClientInfo,
) {
  const now = new Date();
  const uploadDate = todayIst(now);
  const batchId = randomUUID();
  await prisma.$transaction(async (tx) => {
    await filesService.attach(access, fileKeys, [type], { type: DOCUMENT_FILE_REF, id: me.id }, tx);
    await tx.farmerDocument.createMany({
      data: fileKeys.map((fileKey) => ({
        farmerId: me.id,
        type,
        fileKey,
        uploadDate: asDate(uploadDate)!,
        uploadedById: me.userId,
        uploadedByFarmer: true,
        createdAt: now,
        batchId,
        ...extra,
      })),
    });
    await auditService.log(
      {
        actorId: me.userId,
        action: FarmerAudit.DOCUMENTS_ADDED,
        entityType: ENTITY,
        entityId: me.id,
        newValues: { type, count: fileKeys.length, fileKeys, batchId, via: VIA },
        client,
      },
      tx,
    );
  });
  return { batchId, uploadDate, count: fileKeys.length };
}

/** One page of visible batches of `type`, newest first; rows of those batches in file order. */
async function batches(me: OwnFarmer, type: FarmerDocumentType, q: PageQuery) {
  const where = visible(me.id, type);
  const [page, all] = await Promise.all([
    prisma.farmerDocument.groupBy({
      by: ['batchId'],
      where,
      _max: { createdAt: true },
      orderBy: [{ _max: { createdAt: 'desc' } }, { batchId: 'desc' }],
      ...paging(q.page, q.limit),
    }),
    prisma.farmerDocument.groupBy({ by: ['batchId'], where }),
  ]);
  const ids = page.map((b) => b.batchId);
  const rows = ids.length
    ? await prisma.farmerDocument.findMany({ where: { ...where, batchId: { in: ids } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
    : [];
  const byBatch = new Map<string, FarmerDocument[]>(ids.map((id) => [id, []]));
  for (const r of rows) byBatch.get(r.batchId)!.push(r);
  return { groups: ids.map((id) => byBatch.get(id)!), total: all.length };
}

async function mimeTypes(keys: string[]) {
  const files = keys.length
    ? await prisma.storedFile.findMany({ where: { key: { in: keys } }, select: { key: true, mimeType: true } })
    : [];
  return new Map(files.map((f) => [f.key, f.mimeType]));
}

export const farmerDocsAppService = {
  /** F2.12 GET – soil reports, one item per upload. */
  async listSoil(me: OwnFarmer, q: PageQuery, base: string) {
    const { groups, total } = await batches(me, 'SOIL_REPORT', q);
    const firsts = groups.map((g) => g[0]!);
    const farmIds = [...new Set(firsts.map((r) => r.farmId).filter((x): x is string => !!x))];
    const plantationIds = [...new Set(firsts.map((r) => r.plantationId).filter((x): x is string => !!x))];
    const [mimes, farms, plantations] = await Promise.all([
      mimeTypes(groups.flat().map((r) => r.fileKey)),
      // Shown even when soft-deleted later (history).
      farmIds.length ? prisma.farm.findMany({ where: { id: { in: farmIds } }, select: { id: true, name: true } }) : [],
      plantationIds.length
        ? prisma.plantation.findMany({
            where: { id: { in: plantationIds } },
            select: { id: true, varietyText: true, crop: { select: { name: true } }, variety: { select: { name: true } } },
          })
        : [],
    ]);
    const farmBy = new Map(farms.map((f) => [f.id, { id: f.id, name: f.name }]));
    const plantBy = new Map(
      plantations.map((p) => {
        const variety = p.variety?.name ?? p.varietyText;
        return [p.id, { id: p.id, name: variety ? `${p.crop.name} (${variety})` : p.crop.name }];
      }),
    );
    const items = groups.map((g) => {
      const r = g[0]!;
      return {
        id: r.batchId,
        files: g.map((x) => ({ fileKey: x.fileKey, url: signedDownloadUrl(x.fileKey, base), mimeType: mimes.get(x.fileKey) ?? '' })),
        reportDate: day(r.reportDate),
        labName: r.labName,
        farm: r.farmId ? (farmBy.get(r.farmId) ?? null) : null,
        plantation: r.plantationId ? (plantBy.get(r.plantationId) ?? null) : null,
        uploadDate: day(r.uploadDate)!,
      };
    });
    return paginated(items, total, q.page, q.limit);
  },

  /** F2.12 POST – upload a soil report (1–5 files). */
  async addSoil(access: AccessContext, me: OwnFarmer, input: SoilReportInput, client: ClientInfo) {
    const link = await linkIssues(me.id, input.farmId, input.plantationId);
    const issues = [...(await fileKeyIssues(access, input.fileKeys, 'SOIL_REPORT', 'body.fileKeys')), ...link.issues];
    if (issues.length) throw new ValidationError(issues);
    const r = await addBatch(
      access,
      me,
      'SOIL_REPORT',
      input.fileKeys,
      { reportDate: asDate(input.reportDate), labName: input.labName ?? null, farmId: link.farmId, plantationId: link.plantationId },
      client,
    );
    return { id: r.batchId, uploadDate: r.uploadDate };
  },

  /** F2.14 GET – purchased product bills, one item per upload. */
  async listBills(me: OwnFarmer, q: PageQuery, base: string) {
    const { groups, total } = await batches(me, 'PRODUCT_BILL', q);
    const productIds = [...new Set(groups.flatMap((g) => g[0]!.productIds))];
    const products = productIds.length
      ? await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true } })
      : [];
    const productBy = new Map(products.map((p) => [p.id, p]));
    const items = groups.map((g) => {
      const r = g[0]!;
      return {
        id: r.batchId,
        photos: g.map((x) => ({ fileKey: x.fileKey, url: signedDownloadUrl(x.fileKey, base) })),
        products: r.productIds.map((id) => productBy.get(id)).filter((p): p is { id: string; name: string } => !!p),
        purchaseDate: day(r.purchaseDate),
        uploadDate: day(r.uploadDate)!,
      };
    });
    return paginated(items, total, q.page, q.limit);
  },

  /** F2.14 POST – upload a product bill (1–10 photos, ≤ 20 active products). */
  async addBill(access: AccessContext, me: OwnFarmer, input: ProductBillInput, client: ClientInfo) {
    const issues = await fileKeyIssues(access, input.fileKeys, 'PRODUCT_BILL', 'body.fileKeys');
    if (input.productIds.length) {
      const active = await prisma.product.count({ where: { id: { in: input.productIds }, isActive: true } });
      if (active !== input.productIds.length) issues.push({ field: 'body.productIds', message: 'Choose products from the list.' });
    }
    if (issues.length) throw new ValidationError(issues);
    const r = await addBatch(
      access,
      me,
      'PRODUCT_BILL',
      input.fileKeys,
      { purchaseDate: asDate(input.purchaseDate), productIds: input.productIds },
      client,
    );
    return { id: r.batchId, uploadDate: r.uploadDate };
  },

  /** F2.16 – farm & crop photos grouped by upload date (newest first). Not paged; newest PHOTO_CAP photos. */
  async listPhotos(me: OwnFarmer, base: string) {
    const rows = await prisma.farmerDocument.findMany({
      where: visible(me.id, 'FARM_PHOTO'),
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: PHOTO_CAP,
    });
    const groups = new Map<string, { id: string; fileKey: string; url: string; farmId: string | null; plantationId: string | null }[]>();
    for (const r of rows) {
      const d = day(r.uploadDate)!;
      if (!groups.has(d)) groups.set(d, []);
      groups
        .get(d)!
        .push({ id: r.id, fileKey: r.fileKey, url: signedDownloadUrl(r.fileKey, base), farmId: r.farmId, plantationId: r.plantationId });
    }
    return [...groups.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([uploadDate, photos]) => ({ uploadDate, photos }));
  },

  /** F2.17 – upload farm & crop photos (1–10). */
  async addPhotos(access: AccessContext, me: OwnFarmer, input: FarmPhotosInput, client: ClientInfo) {
    const link = await linkIssues(me.id, input.farmId, input.plantationId);
    const issues = [...(await fileKeyIssues(access, input.fileKeys, 'FARM_PHOTO', 'body.fileKeys')), ...link.issues];
    if (issues.length) throw new ValidationError(issues);
    const r = await addBatch(access, me, 'FARM_PHOTO', input.fileKeys, { farmId: link.farmId, plantationId: link.plantationId }, client);
    return { uploadDate: r.uploadDate, count: r.count };
  },

  /**
   * F2.13 / F2.15 / F2.18 – hide a soil report / bill (the whole upload, id = batchId) or one farm photo (id = row id)
   * from the farmer's lists. Files are kept (retention); admins still see the rows.
   */
  async hide(me: OwnFarmer, type: FarmerDocumentType, id: string, client: ClientInfo) {
    const where = type === 'FARM_PHOTO' ? { ...visible(me.id, type), id } : { ...visible(me.id, type), batchId: id };
    await prisma.$transaction(async (tx) => {
      const rows = await tx.farmerDocument.findMany({ where, select: { id: true, batchId: true } });
      if (!rows.length) throw new NotFoundError(type === 'FARM_PHOTO' ? 'Photo' : 'Document');
      await tx.farmerDocument.updateMany({
        where: { id: { in: rows.map((r) => r.id) }, hiddenByFarmerAt: null },
        data: { hiddenByFarmerAt: new Date() },
      });
      await auditService.log(
        {
          actorId: me.userId,
          action: DOCUMENT_HIDDEN,
          entityType: ENTITY,
          entityId: me.id,
          newValues: { type, ids: rows.map((r) => r.id), batchId: rows[0]!.batchId, via: VIA },
          client,
        },
        tx,
      );
    });
    return { id };
  },
};
