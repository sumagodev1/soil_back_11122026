import type { ContentItem } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { liveOf } from '../content/content.service';
import { people } from '../farmers/farmers.shared';
import { resolveAudience } from '../notifications/notifications.audience';
import type { Audience } from '../notifications/notifications.validator';
import { packPricing, pricingTiers } from '../products/products.pricing';
import { packLabel } from '../products/products.service';
import {
  and,
  anyOf,
  areaIn,
  below,
  byCountDesc,
  C,
  dayIn,
  eqId,
  F,
  groupRows,
  inList,
  istDate,
  L,
  LOC_PATHS,
  one,
  optionsOf,
  overlapping,
  ownBy,
  pct,
  perStatus,
  personName,
  q,
  raw,
  round2,
  S,
  sql,
  sumOf,
  tsIn,
  ymd,
  type Column,
  type ReportDef,
  type Row,
  type RunCtx,
} from './reports.catalog';
import { meetingRows } from './reports.farmer';

/** Distributor reports (DA31). OWN = the Distributor was created by the caller unless stated. No Payments report (PRD). */
const app = 'distributor' as const;
/** The FSI bill of sale alias (the active one, else the latest). */
const saleBill = (alias: string) =>
  sql`(SELECT i.bill_no FROM sct_invoices i WHERE i.sale_id = ${raw(alias)}.id ORDER BY (i.state = 'ACTIVE') DESC, i.issued_at DESC LIMIT 1)`;

// ── DISTRIBUTOR_DETAILS ─────────────────────────────────────────────────────
const DISTRIBUTOR_DETAILS: ReportDef = {
  type: 'DISTRIBUTOR_DETAILS',
  app,
  title: 'Distributor details',
  description: 'Distributors with their role, parent, Officer, status, verification, assigned areas and farmers.',
  sectionKeys: ['distributors:list'],
  date: { label: 'Created on', required: false },
  filters: [
    F.tier(),
    F.location(),
    F.multi('status', 'Account status', optionsOf(L.accountStatus)),
    F.multi('verification', 'Verification', optionsOf(L.verification)),
  ],
  columns: [
    C.text('code', 'Code'),
    C.text('businessName', 'Business name'),
    C.text('owner', 'Owner'),
    C.text('mobile', 'Mobile'),
    C.text('role', 'Role'),
    C.text('parent', 'Parent'),
    C.text('officer', 'Officer'),
    C.status('accountStatus', 'Account status', L.accountStatus),
    C.status('verification', 'Verification', L.verification),
    C.text('areas', 'Assigned areas'),
    C.num('farmers', 'Farmers'),
    C.date('createdOn', 'Created on'),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT d.id::text AS id, d.code, d.business_name AS "businessName", d.owner_name AS owner, d.mobile, t.name AS role,
             p.business_name AS parent, ${personName('o')} AS officer, d.account_status::text AS "accountStatus",
             d.verification_status::text AS verification,
             (SELECT string_agg(l.name, ', ' ORDER BY l.name) FROM sct_distributor_areas da JOIN sct_locations l ON l.id = da.location_id
               WHERE da.distributor_id = d.id) AS areas,
             (SELECT COUNT(*)::int FROM sct_farmer_profiles f WHERE f.distributor_id = d.id AND f.deleted_at IS NULL) AS farmers,
             ${istDate(sql`d.created_at`)} AS "createdOn"
        FROM sct_distributor_profiles d
        LEFT JOIN sct_tiers t ON t.id = d.tier_id
        LEFT JOIN sct_distributor_profiles p ON p.id = d.parent_id
        LEFT JOIN sct_officer_profiles o ON o.id = d.officer_id
       WHERE ${and([
         sql`d.deleted_at IS NULL`,
         ownBy(ctx, sql`d.created_by`),
         tsIn(ctx, sql`d.created_at`),
         eqId(ctx, 'tierId', sql`d.tier_id`),
         areaIn('d', await overlapping(ctx)),
         inList(ctx, 'status', sql`d.account_status`),
         inList(ctx, 'verification', sql`d.verification_status`),
       ])}
       ORDER BY d.code, d.id`);
    const n = (s: string) => rows.filter((r) => r.accountStatus === s).length;
    return {
      columns: DISTRIBUTOR_DETAILS.columns as Column[],
      rows,
      summary: [
        S.n('total', 'Total', rows.length),
        S.n('active', 'Active', n('ACTIVE')),
        S.n('pendingActivation', 'Pending activation', n('PENDING_ACTIVATION')),
        S.n('suspended', 'Suspended', n('SUSPENDED')),
        S.n('deactivated', 'Deactivated', n('DEACTIVATED')),
      ],
    };
  },
};

// ── DISTRIBUTOR_FARMERS ─────────────────────────────────────────────────────
const DISTRIBUTOR_FARMERS: ReportDef = {
  type: 'DISTRIBUTOR_FARMERS',
  app,
  title: 'Farmer records',
  description: 'Farmers linked to Distributors, with the Distributor, its role and the farmer’s Officer. OWN = farmers you created.',
  sectionKeys: ['distributors:list', 'farmers:list'],
  date: { label: 'Registered on', required: false },
  filters: [
    F.distributor(),
    F.tier(),
    F.location(),
    F.select('source', 'Source', optionsOf(L.source)),
    F.multi('status', 'Status', optionsOf(L.profileStatus)),
  ],
  columns: [
    C.text('code', 'Farmer ID'),
    C.text('farmer', 'Farmer'),
    C.text('mobile', 'Mobile'),
    C.text('village', 'Village'),
    C.text('distributorCode', 'Distributor code'),
    C.text('distributor', 'Distributor'),
    C.text('role', 'Role'),
    C.text('officer', 'Officer'),
    C.status('source', 'Source', L.source),
    C.status('status', 'Status', L.profileStatus),
    C.date('registeredOn', 'Registered on'),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT f.id::text AS id, f.code, ${personName('f')} AS farmer, f.mobile, v.name AS village, d.code AS "distributorCode",
             d.business_name AS distributor, t.name AS role, ${personName('o')} AS officer, f.source::text AS source,
             f.status::text AS status, ${istDate(sql`f.created_at`)} AS "registeredOn"
        FROM sct_farmer_profiles f
        JOIN sct_distributor_profiles d ON d.id = f.distributor_id
        LEFT JOIN sct_tiers t ON t.id = d.tier_id
        LEFT JOIN sct_officer_profiles o ON o.id = f.officer_id
        LEFT JOIN sct_locations v ON v.id = f.village_id
       WHERE ${and([
         sql`f.deleted_at IS NULL AND d.deleted_at IS NULL`,
         ownBy(ctx, sql`f.created_by`),
         tsIn(ctx, sql`f.created_at`),
         eqId(ctx, 'distributorId', sql`f.distributor_id`),
         eqId(ctx, 'tierId', sql`d.tier_id`),
         anyOf(sql`f.village_id`, await below(ctx)),
         inList(ctx, 'source', sql`f.source`),
         inList(ctx, 'status', sql`f.status`),
       ])}
       ORDER BY f.code, f.id`);
    return {
      columns: DISTRIBUTOR_FARMERS.columns as Column[],
      rows,
      summary: [
        S.n('total', 'Total', rows.length),
        S.n('manual', 'Manual', rows.filter((r) => r.source === 'MANUAL').length),
        S.n('app', 'App', rows.filter((r) => r.source === 'APP').length),
      ],
    };
  },
};

// ── PRODUCT_PRICES ──────────────────────────────────────────────────────────
const productColumns = async (): Promise<Column[]> => {
  const tiers = await pricingTiers();
  return [
    C.text('code', 'Code'),
    C.text('product', 'Product'),
    C.text('category', 'Category'),
    C.text('pack', 'Pack size'),
    C.bool('active', 'Active'),
    C.bool('forOrdering', 'For ordering'),
    C.bool('forFarmerSale', 'For farmer sale'),
    C.money('basePrice', 'Base price'),
    C.money('farmerPrice', 'Farmer price'),
    ...tiers.map((t) => C.money(`tier_${t.id}`, `${t.name} price`)),
    C.date('effectiveFrom', 'Effective from'),
    C.bool('pricingComplete', 'Pricing complete'),
  ];
};
const PRODUCT_PRICES: ReportDef = {
  type: 'PRODUCT_PRICES',
  app,
  title: 'Product information (with prices)',
  description: 'Every pack size with the prices in force today: base, farmer and one price per active role.',
  sectionKeys: ['products:list'],
  date: null,
  filters: [
    F.product(),
    F.select('status', 'Status', [
      { value: 'active', label: 'Active' },
      { value: 'inactive', label: 'Inactive' },
    ]),
  ],
  columns: productColumns,
  async run(ctx) {
    const status = one(ctx, 'status');
    const productId = one(ctx, 'productId');
    const [tiers, products, columns] = await Promise.all([
      pricingTiers(),
      prisma.product.findMany({
        where: { ...(productId ? { id: productId } : {}), ...(status ? { isActive: status === 'active' } : {}) },
        include: {
          category: { select: { name: true } },
          packs: { orderBy: [{ sortOrder: 'asc' }, { unit: 'asc' }, { sizeValue: 'asc' }] },
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      }),
      productColumns(),
    ]);
    const pricing = await packPricing(
      products.flatMap((p) => p.packs.map((k) => k.id)),
      tiers,
      ctx.today,
    );
    const rows: Row[] = [];
    let incomplete = 0;
    for (const p of products) {
      const active = p.packs.filter((k) => k.isActive);
      if (p.isActive && !(active.length > 0 && active.every((k) => pricing.get(k.id)?.complete))) incomplete++;
      for (const k of p.packs) {
        const pr = pricing.get(k.id)!;
        const cur = pr.current;
        const prices = new Map(cur?.rolePrices.map((r) => [r.tierId, r.price]) ?? []);
        rows.push({
          id: k.id,
          code: p.code,
          product: p.name,
          category: p.category?.name ?? null,
          pack: packLabel(k),
          active: p.isActive && k.isActive,
          forOrdering: p.forOrdering,
          forFarmerSale: p.forFarmerSale,
          basePrice: cur ? cur.basePrice : null,
          farmerPrice: cur ? cur.farmerPrice : null,
          ...Object.fromEntries(tiers.map((t) => [`tier_${t.id}`, prices.get(t.id) ?? null])),
          effectiveFrom: cur?.effectiveFrom ?? null,
          pricingComplete: pr.complete,
        });
      }
    }
    return {
      columns,
      rows,
      summary: [
        S.n('products', 'Products', products.length),
        S.n('packs', 'Packs', rows.length),
        S.n('pricingIncomplete', 'Pricing incomplete', incomplete),
      ],
    };
  },
};

// ── FARMER_SALES ────────────────────────────────────────────────────────────
const salesWhere = async (ctx: RunCtx) =>
  and([
    ownBy(ctx, sql`d.created_by`),
    tsIn(ctx, sql`s.confirmed_at`),
    eqId(ctx, 'distributorId', sql`s.distributor_id`),
    eqId(ctx, 'tierId', sql`s.seller_tier_id`),
    one(ctx, 'productId')
      ? sql`EXISTS (SELECT 1 FROM sct_farmer_sale_items it WHERE it.sale_id = s.id AND it.product_id = ${one(ctx, 'productId')}::uuid)`
      : null,
    anyOf(sql`s.farmer_village_id`, await below(ctx)),
    inList(ctx, 'areaResult', sql`s.area_result`),
  ]);
const SALE_GROUPS = { none: 'Sales', distributor: 'Distributor', product: 'Product' };
const FARMER_SALES: ReportDef = {
  type: 'FARMER_SALES',
  app,
  title: 'Sales',
  description: 'Distributor sales to farmers (confirmed in the period), per sale, Distributor or product.',
  sectionKeys: ['invoices:list'],
  date: { label: 'Sale date', required: true },
  filters: [
    F.groupBy(optionsOf(SALE_GROUPS), 'none'),
    F.distributor(),
    F.tier(),
    F.product(),
    F.location('Farmer village'),
    F.multi('areaResult', 'Area', optionsOf(L.areaResult)),
  ],
  columns: [
    C.text('saleNo', 'Sale no'),
    C.dt('date', 'Date'),
    C.text('distributor', 'Distributor'),
    C.text('role', 'Role'),
    C.text('farmer', 'Farmer'),
    C.text('village', 'Village'),
    C.text('billNo', 'Bill no'),
    C.num('items', 'Items'),
    C.money('amount', 'Amount'),
    C.status('area', 'Area', L.areaResult),
  ],
  async run(ctx) {
    const by = (one(ctx, 'groupBy') ?? 'none') as keyof typeof SALE_GROUPS;
    const where = await salesWhere(ctx);
    const list = await q(sql`
      SELECT s.id::text AS id, s.sale_no AS "saleNo", s.confirmed_at AS date, d.id::text AS distributor_id, d.business_name AS distributor,
             t.name AS role, concat(${personName('f')}, ' (', f.code, ')') AS farmer, v.name AS village, ${saleBill('s')} AS "billNo",
             (SELECT COUNT(*)::int FROM sct_farmer_sale_items it WHERE it.sale_id = s.id) AS items,
             s.total_amount::float8 AS amount, s.area_result::text AS area
        FROM sct_farmer_sales s
        JOIN sct_distributor_profiles d ON d.id = s.distributor_id
        LEFT JOIN sct_tiers t ON t.id = s.seller_tier_id
        JOIN sct_farmer_profiles f ON f.id = s.farmer_id
        LEFT JOIN sct_locations v ON v.id = s.farmer_village_id
       WHERE ${where}
       ORDER BY s.confirmed_at DESC, s.id`);
    const summary = [S.n('sales', 'Sales', list.length), S.money('amount', 'Amount', sumOf(list, 'amount'))];
    if (by === 'none') return { columns: FARMER_SALES.columns as Column[], rows: list, summary };
    if (by === 'distributor') {
      const rows = groupRows(list, 'distributor_id', 'distributor', '', (g) => ({
        role: g[0]!.role,
        sales: g.length,
        amount: round2(sumOf(g, 'amount')),
      })).sort(byCountDesc('amount'));
      return {
        columns: [C.text('group', 'Distributor'), C.text('role', 'Role'), C.num('sales', 'Sales'), C.money('amount', 'Amount')],
        rows,
        summary,
      };
    }
    const productId = one(ctx, 'productId');
    const rows = await q(sql`
      SELECT concat(it.product_id::text, ':', it.pack_id::text) AS id, MAX(it.product_name) AS product, MAX(it.unit_pack_size) AS pack,
             SUM(it.quantity)::int AS quantity, SUM(it.amount)::float8 AS amount
        FROM sct_farmer_sale_items it
        JOIN sct_farmer_sales s ON s.id = it.sale_id
        JOIN sct_distributor_profiles d ON d.id = s.distributor_id
       WHERE ${where} ${productId ? sql`AND it.product_id = ${productId}::uuid` : sql``}
       GROUP BY it.product_id, it.pack_id
       ORDER BY amount DESC, product, pack`);
    return {
      columns: [C.text('product', 'Product'), C.text('pack', 'Pack'), C.num('quantity', 'Quantity'), C.money('amount', 'Amount')],
      rows: rows.map((r) => ({ ...r, amount: round2(Number(r.amount)) })),
      summary,
    };
  },
};

// ── ORDERS ──────────────────────────────────────────────────────────────────
const ORDERS: ReportDef = {
  type: 'ORDERS',
  app,
  title: 'Orders',
  description: 'Product orders submitted in the period (drafts never), with buyer, supplier, amount and status.',
  sectionKeys: ['orders:list'],
  date: { label: 'Submitted on', required: true },
  filters: [
    F.multi('status', 'Status', optionsOf(L.orderStatus)),
    F.select('supplierType', 'Supplier', optionsOf(L.supplierType)),
    F.distributor('Distributor (buyer or supplier)'),
    F.tier(),
    F.product(),
    F.location('Buyer location'),
  ],
  columns: [
    C.text('orderNo', 'Order no'),
    C.dt('submitted', 'Submitted'),
    C.text('buyer', 'Buyer'),
    C.text('buyerRole', 'Buyer role'),
    C.text('supplier', 'Supplier'),
    C.num('items', 'Items'),
    C.money('amount', 'Amount'),
    C.status('status', 'Status', L.orderStatus),
    C.dt('processedAt', 'Processed at'),
  ],
  async run(ctx) {
    const distributorId = one(ctx, 'distributorId');
    const productId = one(ctx, 'productId');
    const rows = await q(sql`
      SELECT o.id::text AS id, o.order_no AS "orderNo", o.submitted_at AS submitted, b.business_name AS buyer, bt.name AS "buyerRole",
             CASE WHEN o.supplier_type = 'COMPANY' THEN 'SCT Vedic' ELSE s.business_name END AS supplier,
             (SELECT COUNT(*)::int FROM sct_order_items it WHERE it.order_id = o.id) AS items, o.total_amount::float8 AS amount,
             o.status::text AS status, COALESCE(o.accepted_at, o.rejected_at, o.cancelled_at) AS "processedAt"
        FROM sct_orders o
        JOIN sct_distributor_profiles b ON b.id = o.buyer_id
        LEFT JOIN sct_tiers bt ON bt.id = o.buyer_tier_id
        LEFT JOIN sct_distributor_profiles s ON s.id = o.supplier_id
       WHERE ${and([
         sql`o.status <> 'DRAFT'`,
         ctx.own ? sql`(b.created_by = ${ctx.own}::uuid OR s.created_by = ${ctx.own}::uuid)` : null,
         tsIn(ctx, sql`o.submitted_at`),
         inList(ctx, 'status', sql`o.status`),
         inList(ctx, 'supplierType', sql`o.supplier_type`),
         distributorId ? sql`(o.buyer_id = ${distributorId}::uuid OR o.supplier_id = ${distributorId}::uuid)` : null,
         eqId(ctx, 'tierId', sql`o.buyer_tier_id`),
         productId ? sql`EXISTS (SELECT 1 FROM sct_order_items it WHERE it.order_id = o.id AND it.product_id = ${productId}::uuid)` : null,
         areaIn('b', await overlapping(ctx)),
       ])}
       ORDER BY o.submitted_at DESC, o.id`);
    return {
      columns: ORDERS.columns as Column[],
      rows,
      summary: [
        S.n('orders', 'Orders', rows.length),
        S.money('value', 'Value', sumOf(rows, 'amount')),
        ...perStatus(rows, 'status', L.orderStatus),
      ],
    };
  },
};

// ── INVOICES ────────────────────────────────────────────────────────────────
const INVOICES: ReportDef = {
  type: 'INVOICES',
  app,
  title: 'Invoices',
  description: 'Product order invoices (POI) and farmer sales invoices (FSI) issued in the period, cancelled ones included.',
  sectionKeys: ['invoices:list'],
  date: { label: 'Bill date', required: true },
  filters: [
    F.select('type', 'Type', optionsOf(L.invoiceType)),
    F.select('state', 'State', optionsOf(L.invoiceState)),
    F.distributor(),
    F.tier(),
  ],
  columns: [
    C.text('billNo', 'Bill no'),
    C.status('type', 'Type', L.invoiceType),
    C.dt('billDate', 'Bill date'),
    C.text('seller', 'Seller'),
    C.text('buyer', 'Buyer / Farmer'),
    C.money('amount', 'Amount'),
    C.status('state', 'State', L.invoiceState),
    C.text('cancelReason', 'Cancelled reason'),
    C.text('reissuedFrom', 'Reissued from'),
  ],
  async run(ctx) {
    const own = ctx.own;
    const dist = one(ctx, 'distributorId');
    const tier = one(ctx, 'tierId');
    const rows = await q(sql`
      SELECT i.id::text AS id, i.bill_no AS "billNo", i.type::text AS type, i.issued_at AS "billDate",
             CASE WHEN i.seller_type = 'COMPANY' THEN 'SCT Vedic' ELSE sl.business_name END AS seller,
             CASE WHEN i.type = 'FSI' THEN concat(${personName('fa')}, ' (', fa.code, ')') ELSE bu.business_name END AS buyer,
             i.total_amount::float8 AS amount, i.state::text AS state, i.cancel_reason AS "cancelReason", rf.bill_no AS "reissuedFrom"
        FROM sct_invoices i
        LEFT JOIN sct_distributor_profiles sl ON sl.id = i.seller_id
        LEFT JOIN sct_distributor_profiles bu ON bu.id = i.buyer_id
        LEFT JOIN sct_farmer_profiles fa ON fa.id = i.farmer_id
        LEFT JOIN sct_invoices rf ON rf.id = i.reissued_from_id
        LEFT JOIN sct_orders o ON o.id = i.order_id
        LEFT JOIN sct_farmer_sales fs ON fs.id = i.sale_id
       WHERE ${and([
         tsIn(ctx, sql`i.issued_at`),
         inList(ctx, 'type', sql`i.type`),
         inList(ctx, 'state', sql`i.state`),
         own
           ? sql`(CASE WHEN i.type = 'POI' THEN (sl.created_by = ${own}::uuid OR bu.created_by = ${own}::uuid) ELSE sl.created_by = ${own}::uuid END)`
           : null,
         dist
           ? sql`(CASE WHEN i.type = 'POI' THEN (i.buyer_id = ${dist}::uuid OR i.seller_id = ${dist}::uuid) ELSE i.seller_id = ${dist}::uuid END)`
           : null,
         tier ? sql`(CASE WHEN i.type = 'POI' THEN o.buyer_tier_id = ${tier}::uuid ELSE fs.seller_tier_id = ${tier}::uuid END)` : null,
       ])}
       ORDER BY i.issued_at DESC, i.id`);
    const act = (t: string) => rows.filter((r) => r.type === t && r.state === 'ACTIVE');
    return {
      columns: INVOICES.columns as Column[],
      rows,
      summary: [
        S.n('poiCount', 'POI count', act('POI').length),
        S.money('poiValue', 'POI value', sumOf(act('POI'), 'amount')),
        S.n('fsiCount', 'FSI count', act('FSI').length),
        S.money('fsiValue', 'FSI value', sumOf(act('FSI'), 'amount')),
        S.n('cancelled', 'Cancelled', rows.filter((r) => r.state === 'CANCELLED').length),
      ],
    };
  },
};

// ── FARM_VISITS ─────────────────────────────────────────────────────────────
const FARM_VISITS: ReportDef = {
  type: 'FARM_VISITS',
  app,
  title: 'Farm visits',
  description: 'Distributor farm visits with purpose, location check and the linked task or farmer request.',
  sectionKeys: ['farm_visits:list'],
  date: { label: 'Visited on', required: true },
  filters: [
    F.distributor(),
    F.tier(),
    F.location('Farmer location'),
    F.multi('locationFlag', 'Location flag', optionsOf(L.locationFlag)),
    F.master('purposeId', 'Purpose', 'visit_purpose_distributor'),
  ],
  columns: [
    C.dt('visitedAt', 'Visited at'),
    C.text('distributor', 'Distributor'),
    C.text('role', 'Role'),
    C.text('farmer', 'Farmer'),
    C.text('village', 'Village'),
    C.text('purpose', 'Purpose'),
    C.status('locationFlag', 'Location flag', L.locationFlag),
    C.num('distance', 'Distance (m)'),
    C.text('linkedTask', 'Linked task'),
    C.date('linkedRequest', 'Linked request'),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT v.id::text AS id, v.visited_at AS "visitedAt", d.business_name AS distributor, t.name AS role,
             concat(${personName('f')}, ' (', f.code, ')') AS farmer, vl.name AS village, mv.name AS purpose,
             v.location_flag::text AS "locationFlag", v.distance_from_farm_m AS distance, tk.title AS "linkedTask",
             ${ymd(sql`fr.visit_date`)} AS "linkedRequest"
        FROM sct_distributor_farm_visits v
        JOIN sct_distributor_profiles d ON d.id = v.distributor_id
        LEFT JOIN sct_tiers t ON t.id = d.tier_id
        JOIN sct_farmer_profiles f ON f.id = v.farmer_id
        LEFT JOIN sct_locations vl ON vl.id = f.village_id
        LEFT JOIN sct_master_values mv ON mv.id = v.purpose_id
        LEFT JOIN sct_distributor_tasks tk ON tk.id = v.task_id
        LEFT JOIN sct_farm_visit_requests fr ON fr.id = v.farmer_request_id
       WHERE ${and([
         ownBy(ctx, sql`d.created_by`),
         tsIn(ctx, sql`v.visited_at`),
         eqId(ctx, 'distributorId', sql`v.distributor_id`),
         eqId(ctx, 'tierId', sql`d.tier_id`),
         anyOf(sql`f.village_id`, await below(ctx)),
         inList(ctx, 'locationFlag', sql`v.location_flag`),
         eqId(ctx, 'purposeId', sql`v.purpose_id`),
       ])}
       ORDER BY v.visited_at DESC, v.id`);
    return {
      columns: FARM_VISITS.columns as Column[],
      rows,
      summary: [
        S.n('visits', 'Visits', rows.length),
        S.n('locationMismatch', 'Location mismatch', rows.filter((r) => r.locationFlag === 'LOCATION_MISMATCH').length),
      ],
    };
  },
};

// ── DISTRIBUTOR_TASKS ───────────────────────────────────────────────────────
const DISTRIBUTOR_TASKS: ReportDef = {
  type: 'DISTRIBUTOR_TASKS',
  app,
  title: 'Tasks',
  description: 'Distributor tasks (one row per Distributor copy) due in the period. OWN = tasks you created.',
  sectionKeys: ['distributor_tasks:list'],
  date: { label: 'Due date', required: true },
  filters: [
    F.multi('status', 'Status', optionsOf(L.distTaskStatus)),
    F.master('taskTypeId', 'Task type', 'distributor_task_type'),
    F.distributor(),
    F.tier(),
  ],
  columns: [
    C.text('task', 'Task'),
    C.text('type', 'Type'),
    C.text('distributor', 'Distributor'),
    C.text('role', 'Role'),
    C.dt('due', 'Due'),
    C.status('status', 'Status', L.distTaskStatus),
    C.dt('completedAt', 'Completed at'),
    C.status('reviewStatus', 'Review status', L.reviewStatus),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT t.id::text AS id, t.title AS task, mv.name AS type, d.business_name AS distributor, tr.name AS role, t.due_at AS due,
             t.status::text AS status, t.completed_at AS "completedAt", t.review_status::text AS "reviewStatus"
        FROM sct_distributor_tasks t
        JOIN sct_distributor_task_batches b ON b.id = t.batch_id
        JOIN sct_distributor_profiles d ON d.id = t.distributor_id
        LEFT JOIN sct_tiers tr ON tr.id = d.tier_id
        LEFT JOIN sct_master_values mv ON mv.id = t.task_type_id
       WHERE ${and([
         ownBy(ctx, sql`b.created_by_id`),
         tsIn(ctx, sql`t.due_at`),
         inList(ctx, 'status', sql`t.status`),
         eqId(ctx, 'taskTypeId', sql`t.task_type_id`),
         eqId(ctx, 'distributorId', sql`t.distributor_id`),
         eqId(ctx, 'tierId', sql`d.tier_id`),
       ])}
       ORDER BY t.due_at DESC, d.code, t.id`);
    return { columns: DISTRIBUTOR_TASKS.columns as Column[], rows, summary: perStatus(rows, 'status', L.distTaskStatus) };
  },
};

// ── DISTRIBUTOR_EDUCATION ───────────────────────────────────────────────────
type EduState = 'C' | 'S' | 'P' | 'N';
const DISTRIBUTOR_EDUCATION: ReportDef = {
  type: 'DISTRIBUTOR_EDUCATION',
  app,
  title: 'Educational content progress',
  description:
    'Distributor learning videos and articles (live versions): who must complete each item (its audience), completed, summary notes pending, in progress and not started.',
  sectionKeys: ['edu_distributor:list'],
  date: null,
  filters: [F.groupBy(optionsOf({ distributor: 'Distributor', content: 'Content' }), 'distributor'), F.tier()],
  columns: [
    C.text('code', 'Code'),
    C.text('distributor', 'Distributor'),
    C.text('role', 'Role'),
    C.num('assigned', 'Assigned'),
    C.num('completed', 'Completed'),
    C.num('notesPending', 'Summary notes pending'),
    C.num('inProgress', 'In progress'),
    C.num('notStarted', 'Not started'),
    C.pct('completion', 'Completion %'),
  ],
  async run(ctx) {
    const items = (
      await prisma.contentItem.findMany({
        where: { kind: { in: ['DIST_VIDEO', 'DIST_ARTICLE'] }, isLive: true },
        orderBy: [{ sequence: 'asc' }, { createdAt: 'asc' }],
      })
    ).filter((i) => liveOf(i));
    const audiences = await Promise.all(
      items.map((i) => resolveAudience('DISTRIBUTOR', ((liveOf(i)?.audience as Audience | undefined) ?? { mode: 'ALL' }) as Audience)),
    );
    const userIds = [...new Set(audiences.flatMap((a) => a.userIds))];
    const tierId = one(ctx, 'tierId');
    const [profiles, progress] = await Promise.all([
      prisma.distributorProfile.findMany({
        where: { userId: { in: userIds }, deletedAt: null, ...(ctx.own ? { createdById: ctx.own } : {}), ...(tierId ? { tierId } : {}) },
        select: { id: true, code: true, businessName: true, userId: true, tier: { select: { name: true } } },
        orderBy: { code: 'asc' },
      }),
      prisma.contentProgress.findMany({
        where: { contentId: { in: items.map((i) => i.id) }, userId: { in: userIds } },
        select: { contentId: true, userId: true, version: true, status: true, completedAt: true },
        orderBy: { version: 'desc' },
      }),
    ]);
    const byUser = new Map(profiles.map((p) => [p.userId!, p]));
    const stateOf = (item: ContentItem, userId: string): EduState => {
      const rows = progress.filter((r) => r.contentId === item.id && r.userId === userId && r.version >= (item.requiredVersion ?? 1));
      if (rows.some((r) => !!r.completedAt || r.status === 'COMPLETED' || r.status === 'READ')) return 'C';
      if (!rows.length) return 'N';
      return rows[0]!.status === 'SUMMARY_NOTE_PENDING' ? 'S' : 'P';
    };
    const pairs: { item: ContentItem; profileId: string; s: EduState }[] = [];
    items.forEach((item, n) => {
      for (const u of audiences[n]!.userIds) {
        const p = byUser.get(u);
        if (p) pairs.push({ item, profileId: p.id, s: stateOf(item, u) });
      }
    });
    const counts = (g: { s: EduState }[]) => {
      const completed = g.filter((x) => x.s === 'C').length;
      return {
        assigned: g.length,
        completed,
        notesPending: g.filter((x) => x.s === 'S').length,
        inProgress: g.filter((x) => x.s === 'P').length,
        notStarted: g.filter((x) => x.s === 'N').length,
        completion: pct(completed, g.length),
      };
    };
    const all = counts(pairs);
    const summary = [
      S.n('assigned', 'Assigned', all.assigned),
      S.n('completed', 'Completed', all.completed),
      S.pct('completion', 'Completion %', all.completion),
    ];
    if ((one(ctx, 'groupBy') ?? 'distributor') === 'content') {
      const rows: Row[] = items.map((item) => {
        const snap = liveOf(item) as { title?: { en?: string } } | null;
        const { notStarted: _n, inProgress: _p, ...c } = counts(pairs.filter((x) => x.item.id === item.id));
        return { id: item.id, title: snap?.title?.en ?? (item.title as { en?: string }).en ?? '', type: item.kind, ...c };
      });
      return {
        columns: [
          C.text('title', 'Title'),
          C.status('type', 'Type', L.contentType),
          C.num('assigned', 'Assigned'),
          C.num('completed', 'Completed'),
          C.num('notesPending', 'Summary notes pending'),
          C.pct('completion', 'Completion %'),
        ],
        rows,
        summary,
      };
    }
    const rows: Row[] = profiles
      .map((p) => ({
        id: p.id,
        code: p.code,
        distributor: p.businessName,
        role: p.tier?.name ?? null,
        ...counts(pairs.filter((x) => x.profileId === p.id)),
      }))
      .filter((r) => r.assigned > 0);
    return { columns: DISTRIBUTOR_EDUCATION.columns as Column[], rows, summary };
  },
};

// ── DISTRIBUTOR_MEETINGS ────────────────────────────────────────────────────
const DISTRIBUTOR_MEETINGS: ReportDef = {
  type: 'DISTRIBUTOR_MEETINGS',
  app,
  title: 'Meeting records',
  description: 'Distributor meetings by start date with how many targeted Distributors joined.',
  sectionKeys: ['meetings:list'],
  date: { label: 'Start date', required: true },
  filters: [F.select('type', 'Type', optionsOf(L.meetingType)), F.multi('status', 'Status', optionsOf(L.meetingStatus))],
  columns: [
    C.text('title', 'Title'),
    C.status('type', 'Type', L.meetingType),
    C.dt('start', 'Start'),
    C.num('duration', 'Duration (min)'),
    C.text('audience', 'Audience'),
    C.status('status', 'Status', L.meetingStatus),
    C.num('targeted', 'Targeted'),
    C.num('joined', 'Joined'),
    C.num('notJoined', 'Not joined'),
  ],
  async run(ctx) {
    const rows = (await meetingRows(ctx, 'DISTRIBUTOR')).map((r) => ({
      ...r,
      notJoined: Math.max(0, Number(r.targeted) - Number(r.joined)),
    }));
    return {
      columns: DISTRIBUTOR_MEETINGS.columns as Column[],
      rows,
      summary: [
        S.n('meetings', 'Meetings', rows.length),
        S.n('joined', 'Joined', sumOf(rows, 'joined')),
        S.n('notJoined', 'Not joined', sumOf(rows, 'notJoined')),
      ],
    };
  },
};

// ── VISIT_REQUESTS ──────────────────────────────────────────────────────────
const VISIT_STATUS_LABELS = { ...L.farmerVisitStatus, ...L.seniorVisitStatus };
const VISIT_REQUESTS: ReportDef = {
  type: 'VISIT_REQUESTS',
  app,
  title: 'Visit requests',
  description: 'Farmer visit requests to Distributors (by visit date) or Distributor requests to their seniors (by preferred date).',
  sectionKeys: ['farm_visits:list'],
  date: { label: 'Requested / visit date', required: true },
  filters: [
    F.select(
      'kind',
      'Requests',
      [
        { value: 'FARMER', label: 'Farmer visit requests' },
        { value: 'SENIOR', label: 'Distributor requests to seniors' },
      ],
      'FARMER',
    ),
    F.multi('status', 'Status', optionsOf(VISIT_STATUS_LABELS)),
    F.distributor(),
    F.location(),
  ],
  columns: [
    C.date('visitDate', 'Visit date'),
    C.text('farmer', 'Farmer'),
    C.text('distributor', 'Distributor'),
    C.status('status', 'Status', L.farmerVisitStatus),
    C.dt('farmerDoneAt', 'Farmer marked done'),
    C.dt('distributorDoneAt', 'Distributor visit'),
    C.dt('notCompletedAt', 'Not completed at'),
    C.text('cancelReason', 'Cancel reason'),
  ],
  async run(ctx) {
    const locs = await below(ctx);
    const dist = one(ctx, 'distributorId');
    if ((one(ctx, 'kind') ?? 'FARMER') === 'FARMER') {
      const rows = await q(sql`
        SELECT r.id::text AS id, ${ymd(sql`r.visit_date`)} AS "visitDate", concat(${personName('f')}, ' (', f.code, ')') AS farmer,
               d.business_name AS distributor, r.status::text AS status, r.farmer_done_at AS "farmerDoneAt",
               r.distributor_done_at AS "distributorDoneAt", r.not_completed_at AS "notCompletedAt", r.cancel_reason AS "cancelReason"
          FROM sct_farm_visit_requests r
          JOIN sct_farmer_profiles f ON f.id = r.farmer_id
          JOIN sct_distributor_profiles d ON d.id = r.distributor_id
         WHERE ${and([
           ownBy(ctx, sql`d.created_by`),
           dayIn(ctx, sql`r.visit_date`),
           inList(ctx, 'status', sql`r.status`),
           dist ? sql`r.distributor_id = ${dist}::uuid` : null,
           anyOf(sql`f.village_id`, locs),
         ])}
         ORDER BY r.visit_date DESC, r.id`);
      return { columns: VISIT_REQUESTS.columns as Column[], rows, summary: perStatus(rows, 'status', L.farmerVisitStatus) };
    }
    const rows = await q(sql`
      SELECT sr.id::text AS id, ${ymd(sql`sr.preferred_date`)} AS "preferredDate", rq.business_name AS requester, rc.business_name AS recipient,
             mv.name AS purpose, sr.status::text AS status, ${ymd(sql`sr.planned_visit_date`)} AS "plannedDate", sr.completed_at AS "completedAt"
        FROM sct_senior_visit_requests sr
        JOIN sct_distributor_profiles rq ON rq.id = sr.requester_id
        JOIN sct_distributor_profiles rc ON rc.id = sr.recipient_id
        LEFT JOIN sct_master_values mv ON mv.id = sr.purpose_id
       WHERE ${and([
         ownBy(ctx, sql`rq.created_by`),
         dayIn(ctx, sql`sr.preferred_date`),
         inList(ctx, 'status', sql`sr.status`),
         dist ? sql`(sr.requester_id = ${dist}::uuid OR sr.recipient_id = ${dist}::uuid)` : null,
         anyOf(sql`sr.village_id`, locs),
       ])}
       ORDER BY sr.preferred_date DESC, sr.id`);
    return {
      columns: [
        C.date('preferredDate', 'Preferred date'),
        C.text('requester', 'Requester'),
        C.text('recipient', 'Recipient'),
        C.text('purpose', 'Purpose'),
        C.status('status', 'Status', L.seniorVisitStatus),
        C.date('plannedDate', 'Planned date'),
        C.dt('completedAt', 'Completed at'),
      ],
      rows,
      summary: perStatus(rows, 'status', L.seniorVisitStatus),
    };
  },
};

// ── AREA_ALERTS ─────────────────────────────────────────────────────────────
const AREA_ALERTS: ReportDef = {
  type: 'AREA_ALERTS',
  app,
  title: 'Area alerts',
  description: 'Farmer sales outside the Distributor’s area, with the area not verified, or in another Distributor’s area (cross area).',
  sectionKeys: ['area_alerts:list'],
  date: { label: 'Sale date', required: true },
  filters: [
    F.multi('type', 'Alert type', optionsOf(L.areaAlertType)),
    F.select('reviewStatus', 'Review status', optionsOf(L.alertReview)),
    F.distributor(),
    F.tier(),
    F.location(),
  ],
  columns: [
    C.status('type', 'Alert type', L.areaAlertType),
    C.status('reviewStatus', 'Review status', L.alertReview),
    C.dt('saleDate', 'Sale date'),
    C.text('distributor', 'Distributor'),
    C.text('farmer', 'Farmer'),
    C.text('farmerVillage', 'Farmer village'),
    C.text('areaOwners', 'Area assigned to'),
    C.text('saleNo', 'Sale no'),
    C.text('billNo', 'Bill no'),
    C.money('amount', 'Amount'),
    C.text('relatedDistributor', 'Related distributor'),
    C.text('relatedSaleNo', 'Related sale no'),
    C.text('relatedBillNo', 'Related bill no'),
    C.money('relatedAmount', 'Related amount'),
    C.dt('relatedSaleDate', 'Related sale date'),
    C.text('remarks', 'Remarks'),
    C.text('reviewedBy', 'Reviewed by'),
    C.dt('reviewedAt', 'Reviewed at'),
  ],
  async run(ctx) {
    const dist = one(ctx, 'distributorId');
    const list = await q(sql`
      WITH RECURSIVE ${LOC_PATHS}
      SELECT a.id::text AS id, a.type::text AS type, a.review_status::text AS "reviewStatus", a.sale_at AS "saleDate",
             d.business_name AS distributor, concat(${personName('f')}, ' (', f.code, ')') AS farmer, lp.path AS "farmerVillage",
             (SELECT string_agg(x.business_name, ', ' ORDER BY x.business_name) FROM sct_distributor_profiles x
               WHERE x.id::text = ANY(a.area_owner_ids::text[])) AS "areaOwners",
             s.sale_no AS "saleNo", ${saleBill('s')} AS "billNo", s.total_amount::float8 AS amount,
             rd.business_name AS "relatedDistributor", rs.sale_no AS "relatedSaleNo",
             (SELECT i.bill_no FROM sct_invoices i WHERE i.sale_id = rs.id ORDER BY (i.state = 'ACTIVE') DESC, i.issued_at DESC LIMIT 1) AS "relatedBillNo",
             rs.total_amount::float8 AS "relatedAmount", rs.confirmed_at AS "relatedSaleDate", a.remarks,
             a.reviewed_by_id::text AS reviewed_by_id, a.reviewed_at AS "reviewedAt"
        FROM sct_area_alerts a
        JOIN sct_farmer_sales s ON s.id = a.sale_id
        JOIN sct_distributor_profiles d ON d.id = a.distributor_id
        JOIN sct_farmer_profiles f ON f.id = s.farmer_id
        LEFT JOIN lp ON lp.id = s.farmer_village_id
        LEFT JOIN sct_distributor_profiles rd ON rd.id = a.related_distributor_id
        LEFT JOIN sct_farmer_sales rs ON rs.id = a.related_sale_id
       WHERE ${and([
         ctx.own ? sql`(d.created_by = ${ctx.own}::uuid OR rd.created_by = ${ctx.own}::uuid)` : null,
         tsIn(ctx, sql`a.sale_at`),
         inList(ctx, 'type', sql`a.type`),
         inList(ctx, 'reviewStatus', sql`a.review_status`),
         dist ? sql`(a.distributor_id = ${dist}::uuid OR a.related_distributor_id = ${dist}::uuid)` : null,
         eqId(ctx, 'tierId', sql`d.tier_id`),
         areaIn('d', await overlapping(ctx)),
       ])}
       ORDER BY a.sale_at DESC, a.id`);
    const users = await people(list.map((r) => r.reviewed_by_id as string | null));
    const rows: Row[] = list.map(({ reviewed_by_id, ...r }): Row => ({
      ...r,
      reviewedBy: reviewed_by_id ? (users.get(reviewed_by_id as string)?.name ?? null) : null,
    }));
    return {
      columns: AREA_ALERTS.columns as Column[],
      rows,
      summary: [...perStatus(rows, 'type', L.areaAlertType), S.n('new', 'New', rows.filter((r) => r.reviewStatus === 'NEW').length)],
    };
  },
};

export const DISTRIBUTOR_REPORTS: ReportDef[] = [
  DISTRIBUTOR_DETAILS,
  DISTRIBUTOR_FARMERS,
  PRODUCT_PRICES,
  FARMER_SALES,
  ORDERS,
  INVOICES,
  FARM_VISITS,
  DISTRIBUTOR_TASKS,
  DISTRIBUTOR_EDUCATION,
  DISTRIBUTOR_MEETINGS,
  VISIT_REQUESTS,
  AREA_ALERTS,
];
