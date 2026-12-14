import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService, registerFileAccess } from '../files/files.service';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import { packPricing, priceWarnings, pricingTiers, productPricingComplete, type PricingTier } from './products.pricing';
import type { CreateProductInput, ListProductsQuery, PackInput, SetPricesInput, UpdateProductInput } from './products.validator';

/** SCT products, pack sizes and prices (Admin Panel §7.6). */
const ENTITY = 'product';
export const ProductAudit = {
  CREATED: 'PRODUCT_CREATED',
  UPDATED: 'PRODUCT_UPDATED',
  STATUS_CHANGED: 'PRODUCT_STATUS_CHANGED',
  PACK_ADDED: 'PRODUCT_PACK_ADDED',
  PACK_STATUS_CHANGED: 'PRODUCT_PACK_STATUS_CHANGED',
  PRICES_SET: 'PRODUCT_PRICES_SET',
  PRICES_BULK: 'PRODUCT_PRICES_BULK_UPLOADED',
} as const;

// Product images and leaflets open for whoever may view products.
registerFileAccess(ENTITY, async (access) => access.can('products:view'));

const include = {
  category: { select: { id: true, name: true, isActive: true } },
  packs: { orderBy: [{ sortOrder: 'asc' }, { unit: 'asc' }, { sizeValue: 'asc' }] },
} satisfies Prisma.ProductInclude;
type Row = Prisma.ProductGetPayload<{ include: typeof include }>;

export const packLabel = (p: { sizeValue: Prisma.Decimal | number; unit: string }) =>
  `${Number(p.sizeValue)} ${p.unit === 'LITRE' ? 'L' : p.unit === 'GRAM' ? 'g' : p.unit === 'KG' ? 'kg' : 'ml'}`;

async function onePackOnly() {
  return (await getSetting<string>('products.packsPerProduct')) === 'ONE';
}

async function toDtos(rows: Row[], tiers: PricingTier[]) {
  const pricing = await packPricing(
    rows.flatMap((r) => r.packs.map((p) => p.id)),
    tiers,
  );
  return rows.map((r) => {
    const { packs, ...rest } = r;
    return {
      ...rest,
      packs: packs.map((p) => {
        const pr = pricing.get(p.id)!;
        return {
          id: p.id,
          sizeValue: Number(p.sizeValue),
          unit: p.unit,
          label: packLabel(p),
          isActive: p.isActive,
          current: pr.current,
          upcoming: pr.upcoming,
          missingTiers: pr.missingTiers,
          pricingComplete: pr.complete,
        };
      }),
      pricingComplete: productPricingComplete(packs, pricing),
    };
  });
}

async function findProduct(id: string) {
  const p = await prisma.product.findUnique({ where: { id }, include });
  if (!p) throw new NotFoundError('Product');
  return p;
}

async function dto(id: string) {
  const tiers = await pricingTiers();
  const [d] = await toDtos([await findProduct(id)], tiers);
  return { ...d!, tiers };
}

async function assertCategory(categoryId: string) {
  const c = await prisma.masterValue.findUnique({ where: { id: categoryId } });
  if (!c || c.type !== 'product_category') throw new BadRequestError('Choose a Product Category from the master list');
  if (!c.isActive) throw new BadRequestError(`Category ${c.name} is inactive`);
}

async function assertNameFree(name: string, selfId?: string) {
  const other = await prisma.product.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(selfId ? { id: { not: selfId } } : {}) },
    select: { code: true },
  });
  if (other) throw new ConflictError(`Product name "${name}" is already used by ${other.code}`);
}

function assertPacksUnique(packs: PackInput[]) {
  const seen = new Set<string>();
  for (const p of packs) {
    const k = `${Number(p.sizeValue)}|${p.unit}`;
    if (seen.has(k)) throw new BadRequestError(`Pack size ${packLabel(p)} is listed twice`);
    seen.add(k);
  }
}

/** Ids of products whose pricing is complete (true) or incomplete (false). */
async function idsByPricing(complete: boolean, tiers: PricingTier[]) {
  const all = await prisma.product.findMany({ select: { id: true, packs: { select: { id: true, isActive: true } } } });
  const pricing = await packPricing(
    all.flatMap((p) => p.packs.map((x) => x.id)),
    tiers,
  );
  return all.filter((p) => productPricingComplete(p.packs, pricing) === complete).map((p) => p.id);
}

export const productsService = {
  async list(q: ListProductsQuery) {
    const tiers = await pricingTiers();
    const where: Prisma.ProductWhereInput = {
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(q.status ? { isActive: q.status === 'active' } : {}),
      ...(q.search
        ? {
            OR: [{ name: { contains: q.search, mode: 'insensitive' } }, { code: { contains: q.search, mode: 'insensitive' } }],
          }
        : {}),
      ...(q.pricing ? { id: { in: await idsByPricing(q.pricing === 'complete', tiers) } } : {}),
    };
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await prisma.$transaction([
      prisma.product.findMany({ where, include, orderBy: [{ [q.sortBy]: q.sortOrder }, { id: 'desc' }], skip, take }),
      prisma.product.count({ where }),
    ]);
    return paginated(await toDtos(rows, tiers), total, q.page, q.limit);
  },

  get: dto,

  async create(access: AccessContext, input: CreateProductInput, client: ClientInfo) {
    await assertCategory(input.categoryId);
    await assertNameFree(input.name);
    assertPacksUnique(input.packs);
    if (input.packs.length > 1 && (await onePackOnly()))
      throw new BadRequestError('One pack size per product (setting Products → Pack sizes per product)');
    const id = await prisma.$transaction(async (tx) => {
      const [seq] = await tx.$queryRawUnsafe<{ n: bigint }[]>(`SELECT nextval('sct_product_code_seq') AS n`);
      const { packs, translations, ...fields } = input;
      const p = await tx.product.create({
        data: {
          ...fields,
          code: `PRD-${String(seq!.n).padStart(6, '0')}`,
          translations: (translations ?? {}) as Prisma.InputJsonValue,
          isActive: false,
          createdById: access.userId,
          updatedById: access.userId,
          packs: { create: packs.map((k, i) => ({ sizeValue: k.sizeValue, unit: k.unit, sortOrder: i })) },
        },
      });
      if (input.imageKey) await filesService.attach(access, [input.imageKey], ['PRODUCT_IMAGE'], { type: ENTITY, id: p.id }, tx);
      if (input.leafletKey) await filesService.attach(access, [input.leafletKey], ['PRODUCT_LEAFLET'], { type: ENTITY, id: p.id }, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: ProductAudit.CREATED,
          entityType: ENTITY,
          entityId: p.id,
          newValues: { code: p.code, name: p.name, packs: packs.map(packLabel) },
          client,
        },
        tx,
      );
      return p.id;
    });
    return dto(id);
  },

  async update(access: AccessContext, id: string, input: UpdateProductInput, client: ClientInfo) {
    const p = await findProduct(id);
    if (input.categoryId && input.categoryId !== p.categoryId) await assertCategory(input.categoryId);
    if (input.name && input.name.toLowerCase() !== p.name.toLowerCase()) await assertNameFree(input.name, id);
    const forOrdering = input.forOrdering ?? p.forOrdering;
    const forFarmerSale = input.forFarmerSale ?? p.forFarmerSale;
    if (!forOrdering && !forFarmerSale) throw new BadRequestError('Available For: choose Ordering, Farmer Sale or both');
    const change = diff(p as unknown as Record<string, unknown>, input as Record<string, unknown>);
    if (!change.changed) return dto(id);
    await prisma.$transaction(async (tx) => {
      const { translations, ...fields } = input;
      await tx.product.update({
        where: { id },
        data: {
          ...fields,
          ...(translations ? { translations: translations as Prisma.InputJsonValue } : {}),
          updatedById: access.userId,
        },
      });
      if (input.imageKey && input.imageKey !== p.imageKey)
        await filesService.attach(access, [input.imageKey], ['PRODUCT_IMAGE'], { type: ENTITY, id }, tx);
      if (input.leafletKey && input.leafletKey !== p.leafletKey)
        await filesService.attach(access, [input.leafletKey], ['PRODUCT_LEAFLET'], { type: ENTITY, id }, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: ProductAudit.UPDATED,
          entityType: ENTITY,
          entityId: id,
          oldValues: change.oldValues,
          newValues: change.newValues,
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  /** Active only when every active pack has complete current prices. */
  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const p = await findProduct(id);
    if (p.isActive === isActive) return dto(id);
    if (isActive) {
      const d = await dto(id);
      if (!d.pricingComplete) {
        const names = new Map(d.tiers.map((t) => [t.id, t.name]));
        const gaps = d.packs
          .filter((k) => k.isActive && !k.pricingComplete)
          .map((k) =>
            k.current ? `${k.label}: no ${k.missingTiers.map((t) => names.get(t)).join(', ')} price` : `${k.label}: no current price`,
          );
        throw new BadRequestError(
          d.packs.some((k) => k.isActive) ? `Complete the prices first. ${gaps.join('; ')}` : 'Add an active pack size first',
        );
      }
      if (!p.category.isActive) throw new BadRequestError(`Category ${p.category.name} is inactive`);
    }
    await prisma.$transaction(async (tx) => {
      await tx.product.update({ where: { id }, data: { isActive, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: ProductAudit.STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { isActive: p.isActive },
          newValues: { isActive },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  async addPack(access: AccessContext, id: string, input: PackInput, client: ClientInfo) {
    const p = await findProduct(id);
    if (p.packs.some((k) => Number(k.sizeValue) === input.sizeValue && k.unit === input.unit))
      throw new ConflictError(`Pack size ${packLabel(input)} already exists`);
    if ((await onePackOnly()) && p.packs.some((k) => k.isActive))
      throw new BadRequestError('One pack size per product (setting Products → Pack sizes per product): add a new product instead');
    await prisma.$transaction(async (tx) => {
      await tx.productPack.create({ data: { productId: id, sizeValue: input.sizeValue, unit: input.unit, sortOrder: p.packs.length } });
      await auditService.log(
        {
          actorId: access.userId,
          action: ProductAudit.PACK_ADDED,
          entityType: ENTITY,
          entityId: id,
          newValues: { pack: packLabel(input) },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  async setPackStatus(access: AccessContext, id: string, packId: string, isActive: boolean, client: ClientInfo) {
    const p = await findProduct(id);
    const pack = p.packs.find((k) => k.id === packId);
    if (!pack) throw new NotFoundError('Pack size');
    if (pack.isActive === isActive) return dto(id);
    if (isActive && (await onePackOnly()) && p.packs.some((k) => k.isActive))
      throw new BadRequestError('One pack size per product: deactivate the other pack first');
    if (!isActive && p.isActive && p.packs.filter((k) => k.isActive).length === 1)
      throw new BadRequestError('An active product keeps at least one active pack size');
    await prisma.$transaction(async (tx) => {
      await tx.productPack.update({ where: { id: packId }, data: { isActive } });
      await auditService.log(
        {
          actorId: access.userId,
          action: ProductAudit.PACK_STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          newValues: { pack: packLabel(pack), isActive },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  /**
   * Sets the prices of one pack from Effective From (today or later). One version per date: the same date
   * replaces that version. Changing existing prices needs a reason. Price-order problems are warnings.
   */
  async setPrices(access: AccessContext, id: string, packId: string, input: SetPricesInput, client: ClientInfo) {
    const p = await findProduct(id);
    const pack = p.packs.find((k) => k.id === packId);
    if (!pack) throw new NotFoundError('Pack size');
    const tiers = await pricingTiers();
    const result = await savePriceVersion(access, { productId: id, pack, tiers, input, source: 'manual' }, client);
    return { product: await dto(id), warnings: result.warnings };
  },

  async history(id: string) {
    const p = await findProduct(id);
    const versions = await prisma.priceVersion.findMany({
      where: { packId: { in: p.packs.map((k) => k.id) } },
      include: { rolePrices: true },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
    });
    const users = await prisma.user.findMany({
      where: { id: { in: versions.map((v) => v.createdById).filter((x): x is string => !!x) } },
      select: { id: true, firstName: true, lastName: true },
    });
    const name = new Map(users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ')]));
    const today = todayIst();
    const label = new Map(p.packs.map((k) => [k.id, packLabel(k)]));
    const tierNames = await prisma.tier.findMany({
      where: { id: { in: [...new Set(versions.flatMap((v) => v.rolePrices.map((r) => r.tierId)))] } },
      select: { id: true, name: true },
    });
    const tierName = new Map(tierNames.map((t) => [t.id, t.name]));
    return versions.map((v) => {
      const eff = v.effectiveFrom.toISOString().slice(0, 10);
      return {
        id: v.id,
        packId: v.packId,
        pack: label.get(v.packId) ?? '',
        effectiveFrom: eff,
        upcoming: eff > today,
        basePrice: Number(v.basePrice),
        farmerPrice: Number(v.farmerPrice),
        rolePrices: v.rolePrices.map((r) => ({
          tierId: r.tierId,
          tier: tierName.get(r.tierId) ?? '?',
          price: Number(r.price),
          marginPercent: r.marginPercent === null ? null : Number(r.marginPercent),
        })),
        reason: v.reason,
        source: v.source,
        by: v.createdById ? (name.get(v.createdById) ?? null) : null,
        createdAt: v.createdAt,
      };
    });
  },
};

/** Shared by the price form and the Bulk Price Upload. */
export async function savePriceVersion(
  access: AccessContext,
  args: {
    productId: string;
    pack: { id: string; sizeValue: Prisma.Decimal; unit: string };
    tiers: PricingTier[];
    input: SetPricesInput;
    source: 'manual' | 'bulk';
  },
  client: ClientInfo,
  tx?: Prisma.TransactionClient,
) {
  const { input, tiers, pack } = args;
  if (input.effectiveFrom < todayIst()) throw new BadRequestError('Effective From must be today or later');
  const given = new Map<string, number>();
  for (const r of input.rolePrices) {
    if (given.has(r.tierId)) throw new BadRequestError('Each tier has one price');
    given.set(r.tierId, r.price);
  }
  const unknown = [...given.keys()].filter((t) => !tiers.some((x) => x.id === t));
  if (unknown.length) throw new BadRequestError('Prices are only for active Distributor tiers');
  const missing = tiers.filter((t) => !given.has(t.id));
  if (missing.length) throw new BadRequestError(`Enter the ${missing.map((t) => t.label).join(', ')}`);
  const db = tx ?? prisma;
  const existing = await db.priceVersion.count({ where: { packId: pack.id } });
  if (existing && !input.reason) throw new BadRequestError('Give a reason for the price change (10–250 characters)');
  const warnings = priceWarnings(input, tiers);
  const run = async (t: Prisma.TransactionClient) => {
    const effectiveFrom = new Date(input.effectiveFrom);
    const old = await t.priceVersion.findUnique({ where: { packId_effectiveFrom: { packId: pack.id, effectiveFrom } } });
    if (old) await t.priceVersion.delete({ where: { id: old.id } });
    const v = await t.priceVersion.create({
      data: {
        packId: pack.id,
        effectiveFrom,
        basePrice: input.basePrice,
        farmerPrice: input.farmerPrice,
        reason: input.reason ?? null,
        source: args.source,
        createdById: access.userId,
        rolePrices: {
          create: tiers.map((tier) => ({ tierId: tier.id, price: given.get(tier.id)!, marginPercent: tier.marginPercent })),
        },
      },
    });
    await auditService.log(
      {
        actorId: access.userId,
        action: args.source === 'bulk' ? ProductAudit.PRICES_BULK : ProductAudit.PRICES_SET,
        entityType: ENTITY,
        entityId: args.productId,
        ...(old
          ? { oldValues: { effectiveFrom: input.effectiveFrom, basePrice: Number(old.basePrice), farmerPrice: Number(old.farmerPrice) } }
          : {}),
        newValues: {
          pack: packLabel(pack),
          effectiveFrom: input.effectiveFrom,
          basePrice: input.basePrice,
          farmerPrice: input.farmerPrice,
          rolePrices: Object.fromEntries(tiers.map((t) => [t.code, given.get(t.id)])),
          reason: input.reason ?? null,
          replacedSameDate: !!old,
          warnings,
        },
        client,
      },
      t,
    );
    return v;
  };
  if (tx) await run(tx);
  else await prisma.$transaction(run);
  return { warnings };
}
