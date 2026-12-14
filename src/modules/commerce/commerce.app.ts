import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { fullName, istDayStart, nextDay, people } from '../farmers/farmers.shared';
import { farmDetails, newFarmerIds } from '../distributor-app/distributor-app.farmers';
import { signedDownloadUrl } from '../files/files.service';
import { packLabel } from '../products/products.service';
import { todayIst } from '../profiles/profiles.shared';
import { signInvoiceToken, DOCUMENT_URL_TTL_SEC } from './commerce.document';
import {
  areaResultOf,
  commerceEngine,
  currentVersions,
  eligibleSuppliers,
  lineDto,
  loadBuyer,
  modeSwitches,
  priceItems,
  referenceUsed,
  resolveSupplier,
  saleFarmer,
  villageInfo,
} from './commerce.engine';
import {
  companyName,
  dec,
  distributorParty,
  fromCents,
  lockOrder,
  paymentStatus,
  type InvoiceDocument,
  type InvoiceParty,
} from './commerce.shared';
import type {
  AppFarmersQuery,
  AppProductsQuery,
  ConfirmSaleInput,
  DeliveryLocationInput,
  DraftOrderInput,
  MyInvoicesQuery,
  MyOrdersQuery,
  MyPaymentsQuery,
  MyPaymentsSummaryQuery,
  MySalesQuery,
  PreviewOrderInput,
  PreviewSaleInput,
  ReceivedOrdersQuery,
  SubmitOrderInput,
} from './commerce.validator';

/**
 * The Distributor app's commerce APIs (D4.1 minimal, D5–D8; build step 17). Role-based (the distributor-app router's
 * own-profile guard, approved profiles only). Own records only: other distributors' orders, sales, invoices and
 * payments answer 404. Prices: only the caller's own tier price and the Farmer Selling Price are ever returned —
 * except the buyer's rate on an order received (and its POI), where the caller is the supplier.
 */
const range = (from?: string, to?: string) =>
  from || to ? { ...(from ? { gte: istDayStart(from) } : {}), ...(to ? { lt: istDayStart(nextDay(to)) } : {}) } : undefined;
const TAB_STATUSES = {
  ALL: ['SUBMITTED', 'ACCEPTED', 'INVOICED', 'REJECTED', 'CANCELLED'],
  PENDING: ['SUBMITTED'],
  INVOICED: ['ACCEPTED', 'INVOICED'],
  REJECTED_CANCELLED: ['REJECTED', 'CANCELLED'],
  DRAFT: ['DRAFT'],
} as const;
type Parties = { buyer: InvoiceParty; supplier: InvoiceParty };
const pickInvoice = <T extends { state: string }>(list: T[]) => list.find((i) => i.state === 'ACTIVE') ?? list[0] ?? null;

const locationInclude = { village: { select: { name: true } } } satisfies Prisma.SavedDeliveryLocationInclude;
type SavedRow = Prisma.SavedDeliveryLocationGetPayload<{ include: typeof locationInclude }>;

async function savedDtos(rows: SavedRow[]) {
  const villages = await villageInfo(
    prisma,
    rows.map((r) => r.villageId),
  );
  return rows.map((r) => {
    const v = villages.get(r.villageId);
    return {
      deliveryLocationId: r.id,
      locationName: r.locationName,
      villageId: r.villageId,
      village: r.village.name,
      divisionId: v?.divisionId ?? null,
      division: v?.divisionName ?? null,
      address: r.address,
      contactPerson: r.contactPerson,
      contactNumber: r.contactNumber,
      location: r.latitude !== null && r.longitude !== null ? { latitude: Number(r.latitude), longitude: Number(r.longitude) } : null,
    };
  });
}

async function assertVillage(villageId: string) {
  const v = (await villageInfo(prisma, [villageId])).get(villageId);
  if (!v || !v.live || !v.isActive || v.level !== 'VILLAGE' || !v.divisionId)
    throw new ValidationError([{ field: 'body.villageId', message: 'Choose an active village.' }]);
}

const orderDetailInclude = {
  buyer: { select: { id: true, businessName: true, ownerName: true, mobile: true, tier: { select: { name: true } } } },
  supplier: { select: { id: true, businessName: true, ownerName: true, mobile: true, tier: { select: { name: true } } } },
  items: { orderBy: { sortOrder: 'asc' } },
  deliveryLocations: { orderBy: { seq: 'asc' } },
  events: { orderBy: [{ at: 'asc' }, { id: 'asc' }] },
  payment: { include: { reversal: true } },
  invoices: { select: { id: true, billNo: true, state: true }, orderBy: { issuedAt: 'desc' } },
} satisfies Prisma.OrderInclude;
type OrderDetailRow = Prisma.OrderGetPayload<{ include: typeof orderDetailInclude }>;

/** D6.9 / D6.12 shape. Submitted orders read the parties snapshot; drafts the live profiles. */
async function orderDetailDto(o: OrderDetailRow, view: 'BUYER' | 'SUPPLIER') {
  const p = o.parties as unknown as Parties | null;
  const company = await companyName();
  const supplier =
    o.supplierType === 'COMPANY'
      ? {
          type: 'COMPANY' as const,
          distributorId: null,
          name: p?.supplier.firmName ?? company,
          firmName: p?.supplier.firmName ?? company,
          role: null,
          mobile: null,
        }
      : {
          type: 'DISTRIBUTOR' as const,
          distributorId: o.supplierId,
          name: p?.supplier.name ?? o.supplier!.ownerName,
          firmName: p?.supplier.firmName ?? o.supplier!.businessName,
          role: p?.supplier.role ?? o.supplier!.tier.name,
          mobile: p?.supplier.mobile ?? o.supplier!.mobile,
        };
  const buyer = {
    distributorId: o.buyerId,
    name: p?.buyer.name ?? o.buyer.ownerName,
    firmName: p?.buyer.firmName ?? o.buyer.businessName,
    role: p?.buyer.role ?? o.buyer.tier.name,
    mobile: p?.buyer.mobile ?? o.buyer.mobile,
  };
  const inv = o.invoices.find((i) => i.state === 'ACTIVE') ?? null;
  const allowed: string[] =
    view === 'BUYER'
      ? o.status === 'SUBMITTED'
        ? ['CANCEL']
        : o.status === 'DRAFT'
          ? ['EDIT_DRAFT']
          : []
      : o.status === 'SUBMITTED'
        ? ['ACCEPT', 'REJECT']
        : [];
  return {
    orderId: o.id,
    orderNo: o.orderNo,
    status: o.status,
    orderDate: o.submittedAt ?? o.createdAt,
    supplier,
    buyer,
    lines: o.items.map((l) => ({
      productId: l.productId,
      packId: l.packId,
      name: l.productName,
      unitPackSize: l.unitPackSize,
      quantity: l.quantity,
      rate: Number(l.rate),
      amount: Number(l.amount),
    })),
    totalAmount: Number(o.totalAmount),
    deliveryLocations: o.deliveryLocations.map((d) => ({
      seq: d.seq,
      locationName: d.locationName,
      village: d.villageName,
      address: d.address,
      contactPerson: d.contactPerson,
      contactNumber: d.contactNumber,
      location: d.latitude !== null && d.longitude !== null ? { latitude: Number(d.latitude), longitude: Number(d.longitude) } : null,
      deliveryNote: d.deliveryNote,
    })),
    payment: o.payment
      ? {
          paymentId: o.payment.id,
          mode: o.payment.mode,
          onlineType: o.payment.onlineType,
          transactionReference: o.payment.transactionReference,
          amountPaid: Number(o.payment.amount),
          status: paymentStatus(o.payment),
        }
      : null,
    timeline: o.status === 'DRAFT' ? null : o.events.map((e) => ({ status: e.status, at: e.at, note: e.note })),
    rejectionReason: o.rejectionReason,
    cancelReason: o.cancelReason,
    invoice: inv ? { invoiceId: inv.id, billNo: inv.billNo } : null,
    allowedActions: allowed,
    remarks: o.remarks,
    updatedAt: o.updatedAt,
  };
}

async function ownFarmer(distributorId: string, farmerId: string) {
  const f = await prisma.farmerProfile.findFirst({ where: { id: farmerId, distributorId, deletedAt: null } });
  if (!f) throw new AppError(403, 'NOT_ASSIGNED', 'This record is no longer assigned to you.');
  return f;
}

/** Invoices the distributor may read: POI as buyer or supplier, FSI as seller. */
const myInvoiceWhere = (me: string): Prisma.InvoiceWhereInput => ({
  OR: [
    { type: 'POI', OR: [{ buyerId: me }, { sellerId: me }] },
    { type: 'FSI', sellerId: me },
  ],
});

export const commerceAppService = {
  // ── D4.1 ─────────────────────────────────────────────────────────────────
  /** My farmers; isNew = the Distributor-app New badge (distributor-app.farmers.ts), cleared by D4.2. */
  async farmers(me: string, q: AppFarmersQuery, lang: Parameters<typeof farmDetails>[1] = 'en') {
    const where: Prisma.FarmerProfileWhereInput = {
      distributorId: me,
      deletedAt: null,
      ...(q.villageId ? { villageId: q.villageId } : {}),
      ...(q.source ? { source: q.source } : {}),
    };
    if (q.isNew !== undefined) {
      const ids = await newFarmerIds(me);
      where.id = q.isNew ? { in: ids } : { notIn: ids };
    }
    if (q.search)
      where.OR = [
        { firstName: { contains: q.search, mode: 'insensitive' } },
        { lastName: { contains: q.search, mode: 'insensitive' } },
        { code: { contains: q.search, mode: 'insensitive' } },
        { mobile: { contains: q.search } },
      ];
    const [rows, total] = await Promise.all([
      prisma.farmerProfile.findMany({
        where,
        include: { village: { select: { name: true } } },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.farmerProfile.count({ where }),
    ]);
    const ids = rows.map((f) => f.id);
    const [fresh, land] = await Promise.all([newFarmerIds(me, ids), farmDetails(rows, lang)]);
    return paginated(
      rows.map((f) => ({
        farmerId: f.id,
        farmerCode: f.code,
        name: fullName(f),
        mobile: f.mobile,
        village: f.village.name,
        landArea: land.get(f.id)!.landArea,
        landUnit: land.get(f.id)!.landUnit,
        crops: land.get(f.id)!.crops,
        source: f.source,
        isNew: fresh.includes(f.id),
      })),
      total,
      q.page,
      q.limit,
    );
  },

  // ── D5 Products ──────────────────────────────────────────────────────────
  /** D5.1: one row per active pack of an active product; own tier price only. */
  async products(me: string, q: AppProductsQuery, baseUrl: string) {
    const d = await loadBuyer(prisma, me);
    const product: Prisma.ProductWhereInput = {
      isActive: true,
      ...(q.availableFor === 'ORDERING' ? { forOrdering: true } : q.availableFor === 'FARMER_SALE' ? { forFarmerSale: true } : {}),
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
    };
    const where: Prisma.ProductPackWhereInput = { isActive: true, product };
    const [packs, total] = await Promise.all([
      prisma.productPack.findMany({
        where,
        include: { product: { include: { category: { select: { name: true } } } } },
        orderBy: [
          { product: { sortOrder: 'asc' } },
          { product: { name: 'asc' } },
          { sortOrder: 'asc' },
          { sizeValue: 'asc' },
          { id: 'asc' },
        ],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.productPack.count({ where }),
    ]);
    const versions = await currentVersions(
      prisma,
      packs.map((k) => k.id),
      d.tier.id,
    );
    return paginated(
      packs.map((k) => {
        const v = versions.get(k.id);
        const my = v?.rolePrices[0] ? Number(v.rolePrices[0].price) : null;
        return {
          productId: k.productId,
          packId: k.id,
          name: k.product.name,
          unitPackSize: packLabel(k),
          category: k.product.category.name,
          imageUrl: k.product.imageKey ? signedDownloadUrl(k.product.imageKey, baseUrl) : null,
          myPrice: my,
          farmerSellingPrice: v ? Number(v.farmerPrice) : null,
          priceConfigured: my !== null,
          availableForOrdering: k.product.forOrdering,
          availableForFarmerSale: k.product.forFarmerSale,
        };
      }),
      total,
      q.page,
      q.limit,
    );
  },

  /** D5.2: details + packs (inactive product → 410, unknown → 404). */
  async product(me: string, id: string, baseUrl: string) {
    const d = await loadBuyer(prisma, me);
    const p = await prisma.product.findUnique({
      where: { id },
      include: {
        category: { select: { name: true } },
        packs: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { sizeValue: 'asc' }] },
      },
    });
    if (!p) throw new NotFoundError('Product');
    if (!p.isActive) throw new AppError(410, 'CONTENT_UNAVAILABLE', 'This product is no longer available.');
    const versions = await currentVersions(
      prisma,
      p.packs.map((k) => k.id),
      d.tier.id,
    );
    const packs = p.packs.map((k) => {
      const v = versions.get(k.id);
      const my = v?.rolePrices[0] ? Number(v.rolePrices[0].price) : null;
      return {
        packId: k.id,
        unitPackSize: packLabel(k),
        myPrice: my,
        farmerSellingPrice: v ? Number(v.farmerPrice) : null,
        priceConfigured: my !== null,
      };
    });
    const first = packs[0];
    return {
      productId: p.id,
      name: p.name,
      category: p.category.name,
      description: p.description,
      benefits: p.benefits,
      usage: p.usageVerified ? p.usage : null,
      precautions: p.precautions,
      images: p.imageKey ? [signedDownloadUrl(p.imageKey, baseUrl)] : [],
      unitPackSize: first?.unitPackSize ?? null,
      myPrice: first?.myPrice ?? null,
      farmerSellingPrice: first?.farmerSellingPrice ?? null,
      priceConfigured: first?.priceConfigured ?? false,
      availableForOrdering: p.forOrdering,
      availableForFarmerSale: p.forFarmerSale,
      packs,
    };
  },

  // ── D6 Orders ────────────────────────────────────────────────────────────
  async suppliers(me: string) {
    const buyer = await loadBuyer(prisma, me);
    const ok = await eligibleSuppliers(prisma, buyer);
    return [
      ...(ok.company ? [{ type: 'COMPANY' as const, distributorId: null, name: await companyName() }] : []),
      ...ok.distributors.map((d) => ({
        type: 'DISTRIBUTOR' as const,
        distributorId: d.id,
        firmName: d.businessName,
        name: d.ownerName,
        role: d.tier.name,
        mobile: d.mobile,
      })),
    ];
  },

  async deliveryLocations(me: string) {
    const rows = await prisma.savedDeliveryLocation.findMany({
      where: { distributorId: me, deletedAt: null },
      include: locationInclude,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return savedDtos(rows);
  },
  async addDeliveryLocation(me: string, input: DeliveryLocationInput) {
    await assertVillage(input.villageId);
    const r = await prisma.savedDeliveryLocation.create({
      data: {
        distributorId: me,
        locationName: input.locationName,
        villageId: input.villageId,
        address: input.address,
        contactPerson: input.contactPerson,
        contactNumber: input.contactNumber,
        latitude: input.location ? input.location.latitude.toFixed(6) : null,
        longitude: input.location ? input.location.longitude.toFixed(6) : null,
      },
      include: locationInclude,
    });
    return (await savedDtos([r]))[0]!;
  },
  async updateDeliveryLocation(me: string, id: string, input: DeliveryLocationInput) {
    const own = await prisma.savedDeliveryLocation.findFirst({ where: { id, distributorId: me, deletedAt: null }, select: { id: true } });
    if (!own) throw new NotFoundError('Delivery location');
    await assertVillage(input.villageId);
    const r = await prisma.savedDeliveryLocation.update({
      where: { id },
      data: {
        locationName: input.locationName,
        villageId: input.villageId,
        address: input.address,
        contactPerson: input.contactPerson,
        contactNumber: input.contactNumber,
        latitude: input.location ? input.location.latitude.toFixed(6) : null,
        longitude: input.location ? input.location.longitude.toFixed(6) : null,
      },
      include: locationInclude,
    });
    return (await savedDtos([r]))[0]!;
  },
  async deleteDeliveryLocation(me: string, id: string) {
    const { count } = await prisma.savedDeliveryLocation.updateMany({
      where: { id, distributorId: me, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (!count) throw new NotFoundError('Delivery location');
    return { deliveryLocationId: id, deleted: true as const };
  },

  /** D6.4: lines at the buyer tier's current price. */
  async previewOrder(me: string, input: PreviewOrderInput) {
    const buyer = await loadBuyer(prisma, me);
    await resolveSupplier(prisma, buyer, input.supplier);
    const priced = await priceItems(prisma, input.items, 'ORDER', buyer.tier.id);
    return { lines: priced.lines.map(lineDto), totalAmount: fromCents(priced.totalCents), priceAsOf: new Date() };
  },

  /** D6.5 / D6.6: drafts keep supplier, lines (priced now, re-priced at submit) and remarks. */
  async saveDraft(access: AccessContext, me: string, input: DraftOrderInput, orderId?: string) {
    return prisma.$transaction(async (tx) => {
      const buyer = await loadBuyer(tx, me);
      const sup = await resolveSupplier(tx, buyer, input.supplier);
      const priced = input.items.length ? await priceItems(tx, input.items, 'ORDER', buyer.tier.id) : { lines: [], totalCents: 0 };
      const data = {
        buyerTierId: buyer.tier.id,
        supplierType: sup.type,
        supplierId: sup.supplier?.id ?? null,
        totalAmount: dec(priced.totalCents),
        remarks: input.remarks ?? null,
      };
      let id = orderId;
      if (id) {
        const own = await tx.order.findFirst({ where: { id, buyerId: me }, select: { id: true } });
        if (!own) throw new NotFoundError('Order');
        const o = await lockOrder(tx, id);
        if (o.status !== 'DRAFT') throw new ConflictError('This order is no longer a draft.');
        await tx.order.update({ where: { id }, data });
        await tx.orderItem.deleteMany({ where: { orderId: id } });
      } else {
        id = (await tx.order.create({ data: { ...data, buyerId: me, createdById: access.userId } })).id;
      }
      await tx.orderItem.createMany({
        data: priced.lines.map((l) => ({
          orderId: id!,
          productId: l.productId,
          packId: l.packId,
          productName: l.productName,
          unitPackSize: l.unitPackSize,
          quantity: l.quantity,
          rate: dec(l.rateCents),
          amount: dec(l.amountCents),
          priceVersionId: l.priceVersionId,
          sortOrder: l.sortOrder,
        })),
      });
      const o = await tx.order.findUniqueOrThrow({ where: { id } });
      return { orderId: o.id, status: 'DRAFT' as const, totalAmount: Number(o.totalAmount), updatedAt: o.updatedAt };
    });
  },

  submitOrder: (access: AccessContext, me: string, input: SubmitOrderInput, key: string | undefined, client: ClientInfo) =>
    commerceEngine.submitOrder(access, me, input, key, client),

  /** D6.8 (ALL excludes drafts). */
  async myOrders(me: string, q: MyOrdersQuery) {
    const r = range(q.from, q.to);
    const where: Prisma.OrderWhereInput = {
      buyerId: me,
      status: { in: [...TAB_STATUSES[q.tab]] },
      ...(r ? (q.tab === 'DRAFT' ? { createdAt: r } : { submittedAt: r }) : {}),
    };
    const [rows, total, company] = await Promise.all([
      prisma.order.findMany({
        where,
        include: { supplier: { select: { businessName: true, ownerName: true } } },
        orderBy: [{ submittedAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.order.count({ where }),
      companyName(),
    ]);
    return paginated(
      rows.map((o) => {
        const p = o.parties as unknown as Parties | null;
        return {
          orderId: o.id,
          orderNo: o.orderNo,
          orderDate: o.submittedAt ?? o.createdAt,
          supplier: {
            type: o.supplierType,
            name: o.supplier ? (p?.supplier.name ?? o.supplier.ownerName) : company,
            firmName: o.supplier ? (p?.supplier.firmName ?? o.supplier.businessName) : company,
          },
          totalAmount: Number(o.totalAmount),
          status: o.status,
        };
      }),
      total,
      q.page,
      q.limit,
    );
  },

  async myOrder(me: string, id: string) {
    const o = await prisma.order.findFirst({ where: { id, buyerId: me }, include: orderDetailInclude });
    if (!o) throw new NotFoundError('Order');
    return orderDetailDto(o, 'BUYER');
  },

  cancelOrder: (access: AccessContext, me: string, id: string, reason: string | null, client: ClientInfo) =>
    commerceEngine.cancelOrder(access, me, id, reason, client),

  /** D6.11: orders placed with me (never drafts). */
  async received(me: string, q: ReceivedOrdersQuery) {
    const r = range(q.from, q.to);
    const where: Prisma.OrderWhereInput = { supplierId: me, status: { in: [...TAB_STATUSES[q.status]] }, ...(r ? { submittedAt: r } : {}) };
    const [rows, total] = await Promise.all([
      prisma.order.findMany({
        where,
        orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.order.count({ where }),
    ]);
    return paginated(
      rows.map((o) => {
        const p = o.parties as unknown as Parties;
        return {
          orderId: o.id,
          orderNo: o.orderNo,
          orderDate: o.submittedAt,
          buyer: { distributorId: o.buyerId, name: p.buyer.name, firmName: p.buyer.firmName, role: p.buyer.role },
          totalAmount: Number(o.totalAmount),
          status: o.status,
        };
      }),
      total,
      q.page,
      q.limit,
    );
  },

  async receivedOne(me: string, id: string) {
    const o = await prisma.order.findFirst({ where: { id, supplierId: me, status: { not: 'DRAFT' } }, include: orderDetailInclude });
    if (!o) throw new NotFoundError('Order');
    return orderDetailDto(o, 'SUPPLIER');
  },

  async accept(access: AccessContext, me: string, id: string, client: ClientInfo) {
    await commerceAppService.assertSupplier(me, id);
    return commerceEngine.acceptOrder(access, id, { kind: 'SUPPLIER' }, client);
  },
  async reject(access: AccessContext, me: string, id: string, reason: string, client: ClientInfo) {
    await commerceAppService.assertSupplier(me, id);
    return commerceEngine.rejectOrder(access, id, { kind: 'SUPPLIER', reason }, client);
  },
  async assertSupplier(me: string, id: string) {
    const o = await prisma.order.findFirst({ where: { id, supplierId: me, status: { not: 'DRAFT' } }, select: { id: true } });
    if (!o) throw new NotFoundError('Order');
  },

  // ── D7 Farmer sales ──────────────────────────────────────────────────────
  async areaCheck(me: string, farmerId: string) {
    const f = await ownFarmer(me, farmerId);
    return { farmerId: f.id, areaResult: await areaResultOf(prisma, me, f.villageId) };
  },

  async previewSale(me: string, input: PreviewSaleInput) {
    const seller = await loadBuyer(prisma, me);
    await ownFarmer(me, input.farmerId);
    const farmer = await saleFarmer(prisma, seller, input.farmerId, { requireFullName: false });
    const priced = await priceItems(prisma, input.items, 'SALE', seller.tier.id);
    const soldBy = distributorParty(seller);
    return {
      soldBy: { firmName: soldBy.firmName, name: soldBy.name, role: soldBy.role },
      soldTo: { farmerId: farmer.id, farmerName: fullName(farmer), village: farmer.village.name },
      lines: priced.lines.map(lineDto),
      totalAmount: fromCents(priced.totalCents),
    };
  },

  confirmSale: (access: AccessContext, me: string, input: ConfirmSaleInput, key: string | undefined, client: ClientInfo) =>
    commerceEngine.confirmSale(access, me, input, key, client),

  async mySales(me: string, q: MySalesQuery) {
    const r = range(q.from, q.to);
    const where: Prisma.FarmerSaleWhereInput = {
      distributorId: me,
      ...(q.farmerId ? { farmerId: q.farmerId } : {}),
      ...(r ? { confirmedAt: r } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.farmerSale.findMany({
        where,
        include: { invoices: { select: { id: true, billNo: true, state: true }, orderBy: { issuedAt: 'desc' } } },
        orderBy: [{ confirmedAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.farmerSale.count({ where }),
    ]);
    return paginated(
      rows.map((s) => {
        const inv = pickInvoice(s.invoices);
        return {
          saleId: s.id,
          saleNo: s.saleNo,
          saleDateTime: s.confirmedAt,
          farmerName: (s.parties as { soldTo?: { farmerName?: string } }).soldTo?.farmerName ?? '',
          totalAmount: Number(s.totalAmount),
          areaResult: s.areaResult,
          invoiceId: inv?.id ?? null,
          billNo: inv?.billNo ?? null,
        };
      }),
      total,
      q.page,
      q.limit,
    );
  },

  async mySale(me: string, id: string) {
    const s = await prisma.farmerSale.findFirst({
      where: { id, distributorId: me },
      include: {
        items: { orderBy: { sortOrder: 'asc' } },
        payment: { include: { reversal: true } },
        invoices: { select: { id: true, billNo: true, state: true }, orderBy: { issuedAt: 'desc' } },
      },
    });
    if (!s) throw new NotFoundError('Sale');
    const inv = pickInvoice(s.invoices);
    return {
      saleId: s.id,
      saleNo: s.saleNo,
      saleDateTime: s.confirmedAt,
      farmerId: s.farmerId,
      farmerName: (s.parties as { soldTo?: { farmerName?: string } }).soldTo?.farmerName ?? '',
      lines: s.items.map((l) => ({
        productId: l.productId,
        packId: l.packId,
        name: l.productName,
        unitPackSize: l.unitPackSize,
        quantity: l.quantity,
        rate: Number(l.rate),
        amount: Number(l.amount),
      })),
      totalAmount: Number(s.totalAmount),
      areaResult: s.areaResult,
      payment: {
        paymentId: s.payment!.id,
        mode: s.payment!.mode,
        onlineType: s.payment!.onlineType,
        transactionReference: s.payment!.transactionReference,
        amountPaid: Number(s.payment!.amount),
        status: paymentStatus(s.payment!),
      },
      invoice: inv ? { invoiceId: inv.id, billNo: inv.billNo } : null,
    };
  },

  // ── D8 Invoices & payments ───────────────────────────────────────────────
  async invoices(me: string, q: MyInvoicesQuery) {
    const r = range(q.from, q.to);
    const and: Prisma.InvoiceWhereInput[] = [myInvoiceWhere(me), { type: q.type }];
    if (r) and.push({ issuedAt: r });
    if (q.search) {
      const s = q.search;
      and.push({
        OR: [
          { billNo: { contains: s, mode: 'insensitive' } },
          { order: { orderNo: { contains: s, mode: 'insensitive' } } },
          { sale: { saleNo: { contains: s, mode: 'insensitive' } } },
          { farmer: { OR: [{ firstName: { contains: s, mode: 'insensitive' } }, { lastName: { contains: s, mode: 'insensitive' } }] } },
        ],
      });
    }
    const where = { AND: and };
    const [rows, total] = await Promise.all([
      prisma.invoice.findMany({
        where,
        include: {
          order: { select: { orderNo: true, payment: { include: { reversal: true } } } },
          sale: { select: { saleNo: true, payment: { include: { reversal: true } } } },
        },
        orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.invoice.count({ where }),
    ]);
    return paginated(
      rows.map((i) => {
        const doc = i.document as unknown as InvoiceDocument;
        const myRole = i.type === 'FSI' ? 'SELLER' : i.buyerId === me ? 'BUYER' : 'SUPPLIER';
        const counterparty =
          i.type === 'FSI' ? (doc.soldTo?.farmerName ?? '') : myRole === 'BUYER' ? doc.seller.firmName : (doc.buyer?.firmName ?? '');
        return {
          invoiceId: i.id,
          type: i.type,
          billNo: i.billNo,
          billDate: i.issuedAt,
          ...(i.type === 'POI' ? { orderNo: i.order?.orderNo ?? null } : { saleNo: i.sale?.saleNo ?? null }),
          myRole,
          counterparty,
          totalAmount: Number(i.totalAmount),
          paymentStatus: paymentStatus((i.order?.payment ?? i.sale?.payment)!),
          invoiceState: i.state,
        };
      }),
      total,
      q.page,
      q.limit,
    );
  },

  async invoice(me: string, id: string) {
    const i = await prisma.invoice.findFirst({ where: { AND: [{ id }, myInvoiceWhere(me)] } });
    if (!i) throw new NotFoundError('Invoice');
    return { invoiceId: i.id, invoiceState: i.state, ...(i.document as unknown as InvoiceDocument) };
  },

  /** D8.3: a 5-minute signed link to the printable HTML document (GET /invoice-documents/{token}). */
  async invoicePdf(me: string, id: string, baseUrl: string) {
    const i = await prisma.invoice.findFirst({ where: { AND: [{ id }, myInvoiceWhere(me)] }, select: { id: true } });
    if (!i) throw new NotFoundError('Invoice');
    return {
      pdfUrl: `${baseUrl}/invoice-documents/${signInvoiceToken(i.id)}`,
      format: 'HTML' as const,
      expiresInSec: DOCUMENT_URL_TTL_SEC,
    };
  },

  /** D8.4 (default: the current IST month), net of reversals. */
  async paymentsSummary(me: string, q: MyPaymentsSummaryQuery) {
    const today = todayIst();
    const from = q.from ?? (q.to ? undefined : `${today.slice(0, 8)}01`);
    const to = q.to ?? (q.from ? undefined : today);
    const recordedAt = range(from, to);
    const base = { reversal: { is: null }, ...(recordedAt ? { recordedAt } : {}) } satisfies Prisma.PaymentWhereInput;
    const [paid, received] = await Promise.all([
      prisma.payment.aggregate({ where: { ...base, kind: 'PRODUCT_ORDER', payerDistributorId: me }, _sum: { amount: true } }),
      prisma.payment.aggregate({ where: { ...base, kind: 'FARMER_SALE', distributorId: me }, _sum: { amount: true } }),
    ]);
    return {
      totalPaidToSuppliers: Number(paid._sum.amount ?? 0),
      totalReceivedFromFarmers: Number(received._sum.amount ?? 0),
      from: from ?? null,
      to: to ?? null,
    };
  },

  async payments(me: string, q: MyPaymentsQuery) {
    const recordedAt = range(q.from, q.to);
    const paid: Prisma.PaymentWhereInput = { kind: 'PRODUCT_ORDER', payerDistributorId: me };
    const received: Prisma.PaymentWhereInput = { kind: 'FARMER_SALE', distributorId: me };
    const where: Prisma.PaymentWhereInput = {
      ...(q.direction === 'PAID' ? paid : q.direction === 'RECEIVED' ? received : { OR: [paid, received] }),
      ...(recordedAt ? { recordedAt } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        include: paymentInclude,
        orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.payment.count({ where }),
    ]);
    const company = await companyName();
    return paginated(
      rows.map((p) => ({
        paymentId: p.id,
        direction: p.kind === 'PRODUCT_ORDER' ? ('PAID' as const) : ('RECEIVED' as const),
        reference: referenceOf(p),
        counterparty: counterpartyOf(p, company),
        mode: p.mode,
        onlineType: p.onlineType,
        amountPaid: Number(p.amount),
        status: paymentStatus(p),
        recordedAt: p.recordedAt,
      })),
      total,
      q.page,
      q.limit,
    );
  },

  async payment(me: string, id: string) {
    const p = await prisma.payment.findFirst({
      where: {
        id,
        OR: [
          { kind: 'PRODUCT_ORDER', payerDistributorId: me },
          { kind: 'FARMER_SALE', distributorId: me },
        ],
      },
      include: paymentInclude,
    });
    if (!p) throw new NotFoundError('Payment');
    const users = await people([p.reversal?.reversedById]);
    return {
      paymentId: p.id,
      reference: referenceOf(p),
      direction: p.kind === 'PRODUCT_ORDER' ? ('PAID' as const) : ('RECEIVED' as const),
      counterparty: counterpartyOf(p, await companyName()),
      mode: p.mode,
      onlineType: p.onlineType,
      amountPaid: Number(p.amount),
      transactionReference: p.transactionReference,
      status: paymentStatus(p),
      recordedAt: p.recordedAt,
      recordedBy: p.recordedByName,
      reversals: p.reversal
        ? [{ reason: p.reversal.reason, at: p.reversal.reversedAt, by: users.get(p.reversal.reversedById)?.name ?? 'SCT Admin' }]
        : [],
    };
  },

  /** D8.7: CASH, and ONLINE with its enabled types. */
  async paymentModes() {
    const on = await modeSwitches();
    const onlineTypes = (['UPI', 'CARD'] as const).filter((t) => on[t]);
    return [
      { mode: 'CASH' as const, enabled: on.CASH },
      { mode: 'ONLINE' as const, enabled: onlineTypes.length > 0, onlineTypes },
    ];
  },

  async checkReference(me: string, reference: string) {
    return { usedBefore: await referenceUsed(prisma, me, reference) };
  },
};

const paymentInclude = {
  reversal: true,
  payerFarmer: { select: { firstName: true, lastName: true } },
  payeeDistributor: { select: { businessName: true } },
  order: { select: { orderNo: true, invoices: { select: { id: true, billNo: true, state: true }, orderBy: { issuedAt: 'desc' } } } },
  sale: { select: { saleNo: true, invoices: { select: { id: true, billNo: true, state: true }, orderBy: { issuedAt: 'desc' } } } },
} satisfies Prisma.PaymentInclude;
type AppPaymentRow = Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>;

function referenceOf(p: AppPaymentRow) {
  const inv = pickInvoice(p.order?.invoices ?? p.sale?.invoices ?? []);
  return p.kind === 'PRODUCT_ORDER'
    ? { kind: p.kind, orderNo: p.order?.orderNo ?? null, billNo: inv?.billNo ?? null, invoiceId: inv?.id ?? null }
    : { kind: p.kind, saleNo: p.sale?.saleNo ?? null, billNo: inv?.billNo ?? null, invoiceId: inv?.id ?? null };
}
function counterpartyOf(p: AppPaymentRow, company: string) {
  return p.kind === 'PRODUCT_ORDER' ? (p.payeeDistributor?.businessName ?? company) : p.payerFarmer ? fullName(p.payerFarmer) : '';
}
