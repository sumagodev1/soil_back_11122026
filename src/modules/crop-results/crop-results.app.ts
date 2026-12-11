import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { OwnFarmer } from '../farmer-app/farmer-app.service';
import { filesService, signedDownloadUrl } from '../files/files.service';
import { nameIn } from '../field-work/field.shared';
import { assertSameSubmission, isUniqueViolation, notFound } from '../field-work/visits.shared';
import { CROP_RESULT_FILE_REF, CROP_RESULT_NOT_FOUND, plantationLabel } from './crop-results.shared';
import { OWN_PLANTATION_MESSAGE, PRODUCTS_MESSAGE, type MyCropResultsQuery, type SubmitCropResultInput } from './crop-results.validator';

/**
 * Farmer App Module 18 (F12.1–F12.3, F12.7; step 19): the farmer's own crop results. A deleted result is hidden from
 * the farmer (404) and kept for admins. No notification on submit.
 */
const productName = (p: { name: string; translations: unknown }, lang: string | null) =>
  (lang && (p.translations as Record<string, { name?: string } | undefined> | null)?.[lang]?.name) || p.name;

const include = {
  crop: { select: { id: true, name: true, translations: true } },
  plantation: {
    select: {
      id: true,
      plantationDate: true,
      deletedAt: true,
      crop: { select: { name: true, translations: true } },
      farm: { select: { name: true } },
    },
  },
} satisfies Prisma.CropResultInclude;
type Row = Prisma.CropResultGetPayload<{ include: typeof include }>;

/** The plantation ({id, name}) while it is live; null for Other Crop or a deleted plantation. */
const plantationOf = (r: Row, lang: string | null) =>
  r.plantation && !r.plantation.deletedAt
    ? { id: r.plantation.id, name: plantationLabel(nameIn(r.plantation.crop, lang), r.plantation.farm.name, r.plantation.plantationDate) }
    : null;
const cropNameOf = (r: Row, lang: string | null) => (r.crop ? nameIn(r.crop, lang) : r.otherCropName);

/** The stored fields compared on an idempotent repeat (built the same way from the row and from the body). */
const stored = (v: {
  plantationId: string | null;
  otherCropName: string | null;
  photoKeys: string[];
  productIds: string[];
  description: string | null;
}) => ({
  plantationId: v.plantationId,
  otherCropName: v.otherCropName,
  photoKeys: v.photoKeys,
  productIds: v.productIds,
  description: v.description,
});

async function ownLive(me: OwnFarmer, id: string) {
  const r = await prisma.cropResult.findFirst({ where: { id, farmerId: me.id, deletedByFarmerAt: null }, include });
  if (!r) throw notFound(CROP_RESULT_NOT_FOUND);
  return r;
}

export const cropResultsAppService = {
  /** Pickers of F57: own live plantations (newest plantation date first) and active SCT products. */
  async options(me: OwnFarmer) {
    const [plantations, products] = await Promise.all([
      prisma.plantation.findMany({
        where: { farmerId: me.id, deletedAt: null },
        select: { id: true, plantationDate: true, crop: { select: { name: true, translations: true } }, farm: { select: { name: true } } },
        orderBy: [{ plantationDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
      }),
      prisma.product.findMany({
        where: { isActive: true },
        select: { id: true, name: true, translations: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return {
      plantations: plantations.map((p) => {
        const cropName = nameIn(p.crop, me.language);
        return { id: p.id, label: plantationLabel(cropName, p.farm.name, p.plantationDate), cropName };
      }),
      products: products.map((p) => ({ id: p.id, name: productName(p, me.language) })),
    };
  },

  /** F12.1: own, not deleted, newest first. */
  async list(me: OwnFarmer, q: MyCropResultsQuery, baseUrl: string) {
    const where: Prisma.CropResultWhereInput = { farmerId: me.id, deletedByFarmerAt: null };
    const [rows, total] = await Promise.all([
      prisma.cropResult.findMany({
        where,
        include,
        orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.cropResult.count({ where }),
    ]);
    const items = rows.map((r) => ({
      cropResultId: r.id,
      cropName: cropNameOf(r, me.language),
      plantationName: plantationOf(r, me.language)?.name ?? null,
      otherCropName: r.otherCropName,
      firstPhotoUrl: r.photoKeys[0] ? signedDownloadUrl(r.photoKeys[0], baseUrl) : null,
      photoCount: r.photoKeys.length,
      submittedOn: r.submittedAt,
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** F12.7 */
  async get(me: OwnFarmer, id: string, baseUrl: string) {
    const r = await ownLive(me, id);
    const products = r.productIds.length
      ? await prisma.product.findMany({ where: { id: { in: r.productIds } }, select: { id: true, name: true, translations: true } })
      : [];
    const byId = new Map(products.map((p) => [p.id, p]));
    return {
      cropResultId: r.id,
      plantation: plantationOf(r, me.language),
      otherCropName: r.otherCropName,
      photos: r.photoKeys.map((fileKey) => ({ fileKey, url: signedDownloadUrl(fileKey, baseUrl) })),
      products: r.productIds
        .map((pid) => byId.get(pid))
        .filter((p): p is NonNullable<typeof p> => !!p)
        .map((p) => ({ id: p.id, name: productName(p, me.language) })),
      description: r.description,
      submittedOn: r.submittedAt,
    };
  },

  /** F12.2 🔒: same Idempotency-Key + same body → the first 201; a different body → 409 DUPLICATE_SUBMISSION. */
  async submit(access: AccessContext, me: OwnFarmer, input: SubmitCropResultInput, key: string | undefined) {
    const sent = stored({
      plantationId: input.plantationId ?? null,
      otherCropName: input.plantationId ? null : input.otherCropName,
      photoKeys: input.photoFileKeys,
      productIds: input.productIds,
      description: input.description,
    });
    const repeat = async () => {
      if (!key) return null;
      const r = await prisma.cropResult.findUnique({ where: { farmerId_idempotencyKey: { farmerId: me.id, idempotencyKey: key } } });
      if (!r) return null;
      assertSameSubmission(stored(r), sent);
      return { cropResultId: r.id, submittedOn: r.submittedAt };
    };
    const before = await repeat();
    if (before) return before;
    try {
      return await prisma.$transaction(async (tx) => {
        const issues: ErrorDetail[] = [];
        let cropId: string | null = null;
        if (sent.plantationId) {
          const p = await tx.plantation.findFirst({
            where: { id: sent.plantationId, farmerId: me.id, deletedAt: null },
            select: { cropId: true },
          });
          if (!p) issues.push({ field: 'body.plantationId', message: OWN_PLANTATION_MESSAGE });
          else cropId = p.cropId;
        }
        if (sent.productIds.length) {
          const n = await tx.product.count({ where: { id: { in: sent.productIds }, isActive: true } });
          if (n !== sent.productIds.length) issues.push({ field: 'body.productIds', message: PRODUCTS_MESSAGE });
        }
        if (issues.length) throw new ValidationError(issues);
        const r = await tx.cropResult.create({
          data: {
            farmerId: me.id,
            plantationId: sent.plantationId,
            cropId,
            otherCropName: sent.otherCropName,
            photoKeys: sent.photoKeys,
            productIds: sent.productIds,
            description: sent.description,
            idempotencyKey: key ?? null,
          },
        });
        await filesService.attach(access, sent.photoKeys, ['CROP_RESULT_PHOTO'], { type: CROP_RESULT_FILE_REF, id: r.id }, tx);
        return { cropResultId: r.id, submittedOn: r.submittedAt };
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        const again = await repeat();
        if (again) return again;
      }
      throw e;
    }
  },

  /** F12.3: hidden from the farmer, kept for admins. */
  async remove(me: OwnFarmer, id: string) {
    const { count } = await prisma.cropResult.updateMany({
      where: { id, farmerId: me.id, deletedByFarmerAt: null },
      data: { deletedByFarmerAt: new Date() },
    });
    if (!count) throw notFound(CROP_RESULT_NOT_FOUND);
    return { cropResultId: id };
  },
};
