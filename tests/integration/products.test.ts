import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';

/** Step 9: products, pack sizes, role-wise prices, price history, Bulk Price Upload. */

async function call(method: 'get' | 'post' | 'put' | 'patch', path: string, body?: unknown, token?: string) {
  const t = token ?? (await superAdmin()).token;
  const r = api()[method](`${P}${path}`).set(bearer(t));
  return body === undefined ? r : r.send(body as object);
}
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const tomorrow = () => new Date(Date.now() + 330 * 60_000 + 86_400_000).toISOString().slice(0, 10);

async function category() {
  const r = await call('post', '/masters/product_category', { name: `Cat ${uid()}` });
  expect(r.status).toBe(201);
  return r.body.data.id as string;
}
type Column = { id: string; label: string; depth: number; name: string };
async function columns(): Promise<Column[]> {
  return (await call('get', '/products/price-columns')).body.data;
}
/** Prices that respect the tier order: higher tiers pay less. */
const prices = (cols: Column[], base = 100) => ({
  basePrice: base,
  rolePrices: cols.map((c) => ({ tierId: c.id, price: base + 10 * (c.depth + 1) })),
  farmerPrice: base + 100,
});

describe('Products & prices (SCT)', () => {
  it('creates a product inactive, prices each pack, then activates it', async () => {
    const categoryId = await category();
    const name = `Soil Charger ${uid()}`;
    const r = await call('post', '/products', {
      name,
      categoryId,
      packs: [
        { sizeValue: 500, unit: 'ML' },
        { sizeValue: 1, unit: 'LITRE' },
      ],
    });
    expect(r.status).toBe(201);
    const p = r.body.data;
    expect(p).toMatchObject({ isActive: false, pricingComplete: false });
    expect(p.code).toMatch(/^PRD-\d{6}$/);
    expect((await call('post', '/products', { name: name.toUpperCase(), categoryId, packs: [{ sizeValue: 1, unit: 'KG' }] })).status).toBe(
      409,
    );
    expect(
      (
        await call('post', '/products', {
          name: `Dup ${uid()}`,
          categoryId,
          packs: [
            { sizeValue: 1, unit: 'KG' },
            { sizeValue: 1, unit: 'KG' },
          ],
        })
      ).status,
    ).toBe(400);
    expect((await call('patch', `/products/${p.id}/status`, { isActive: true })).status).toBe(400);

    const cols = await columns();
    const [ml, l] = p.packs;
    const path = (k: { id: string }) => `/products/${p.id}/packs/${k.id}/prices`;
    expect((await call('put', path(ml), { ...prices(cols), effectiveFrom: '2020-01-01' })).status).toBe(400);
    expect(
      (await call('put', path(ml), { ...prices(cols), rolePrices: prices(cols).rolePrices.slice(1), effectiveFrom: today() })).status,
    ).toBe(400);
    expect((await call('put', path(ml), { ...prices(cols), basePrice: 10.555, effectiveFrom: today() })).status).toBe(422);
    const saved = await call('put', path(ml), { ...prices(cols), effectiveFrom: today() });
    expect(saved.status).toBe(200);
    expect(saved.body.data.warnings).toEqual([]);
    // A farmer price below a tier price is a warning, not an error.
    const warn = await call('put', path(l), { ...prices(cols, 200), farmerPrice: 1, effectiveFrom: today() });
    expect(warn.status).toBe(200);
    expect(warn.body.data.warnings[0]).toMatch(/Farmer Selling Price/);

    // Changing prices needs a reason; a future date is an upcoming version.
    expect((await call('put', path(ml), { ...prices(cols, 120), effectiveFrom: tomorrow() })).status).toBe(400);
    const next = await call('put', path(ml), { ...prices(cols, 120), effectiveFrom: tomorrow(), reason: 'Raw material cost increase' });
    const pack = next.body.data.product.packs.find((k: { id: string }) => k.id === ml.id);
    expect(pack.current.basePrice).toBe(100);
    expect(pack.upcoming[0]).toMatchObject({ basePrice: 120, effectiveFrom: tomorrow() });

    const active = await call('patch', `/products/${p.id}/status`, { isActive: true });
    expect(active.body.data).toMatchObject({ isActive: true, pricingComplete: true });
    const history = await call('get', `/products/${p.id}/price-history`);
    expect(history.body.data).toHaveLength(3);
    expect(await prisma.auditLog.count({ where: { entityId: p.id, action: 'PRODUCT_PRICES_SET' } })).toBe(3);

    // A new tier makes the product Pricing Incomplete.
    const t = uid().toUpperCase();
    await call('post', '/tiers', { code: `PX_${t}`, name: `PX ${t}`, areaLevel: 'DISTRICT', marginPercent: 5 });
    const after = await call('get', `/products/${p.id}`);
    expect(after.body.data.pricingComplete).toBe(false);
    const incomplete = await call('get', `/products?pricing=incomplete&search=${p.code}`);
    expect(incomplete.body.data.map((x: { id: string }) => x.id)).toEqual([p.id]);
    await prisma.tier.updateMany({ where: { code: `PX_${t}` }, data: { isActive: false } });
  });

  it('lists the newest product first by default; sortBy name still works', async () => {
    const categoryId = await category();
    const tag = `Newest ${uid()}`;
    const make = async (n: string) =>
      (await call('post', '/products', { name: `${tag} ${n}`, categoryId, packs: [{ sizeValue: 1, unit: 'KG' }] })).body.data.id as string;
    const a = await make('A');
    const b = await make('B');
    const ids = async (q = '') =>
      ((await call('get', `/products?limit=100&search=${encodeURIComponent(tag)}${q}`)).body.data as { id: string }[]).map((p) => p.id);
    expect(await ids()).toEqual([b, a]);
    expect(await ids('&sortBy=name&sortOrder=asc')).toEqual([a, b]);
  });

  it('uses the products permissions', async () => {
    const viewer = await createUser({ 'products:list': 'ALL' });
    expect((await call('get', '/products', undefined, viewer.token)).status).toBe(200);
    expect((await call('post', '/products', { name: 'X', categoryId: await category(), packs: [] }, viewer.token)).status).toBe(403);
  });

  it('bulk upload: template, preview with row/column errors, import valid rows', async () => {
    const categoryId = await category();
    const p = (await call('post', '/products', { name: `Bulk ${uid()}`, categoryId, packs: [{ sizeValue: 250, unit: 'GRAM' }] })).body.data;
    const cols = await columns();
    const { token } = await superAdmin();
    const tpl = await api()
      .get(`${P}/products/prices/bulk/template`)
      .set(bearer(token))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(tpl.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(tpl.body as ArrayBuffer);
    const header = (wb.worksheets[0]!.getRow(1).values as string[]).slice(1);
    expect(header).toEqual([
      'Product ID',
      'Product Name',
      'Category',
      'Pack Size',
      'Unit',
      'Base Price',
      ...cols.map((c) => c.label),
      'Farmer Selling Price',
    ]);

    const row = (code: string, size: string, unit: string, base: string) =>
      [code, 'n', 'c', size, unit, base, ...cols.map((c) => String(150 + c.depth * 10)), '300'].join(',');
    const csv = [
      header.map((h) => `"${h}"`).join(','),
      row(p.code, '250', 'GRAM', '140'),
      row(p.code, '999', 'GRAM', '140'),
      row('PRD-999999', '1', 'KG', '1'),
      row(p.code, '250', 'GRAM', '-5'),
    ].join('\n');
    const pre = await api().post(`${P}/products/prices/bulk/preview`).set(bearer(token)).set('Content-Type', 'text/csv').send(csv);
    expect(pre.status).toBe(200);
    expect(pre.body.data.summary).toMatchObject({ total: 4, valid: 1, errors: 3 });
    expect(pre.body.data.rows[1].errors[0]).toMatchObject({ column: 'Pack Size' });
    expect(pre.body.data.rows[2].errors[0]).toMatchObject({ column: 'Product ID' });
    expect(pre.body.data.rows[3].errors.map((e: { column: string }) => e.column)).toEqual(expect.arrayContaining(['Base Price']));

    const bad = await api()
      .post(`${P}/products/prices/bulk/commit`)
      .query({ effectiveFrom: today(), reason: 'short' })
      .set(bearer(token))
      .set('Content-Type', 'text/csv')
      .send(csv);
    expect(bad.status).toBe(422);
    const done = await api()
      .post(`${P}/products/prices/bulk/commit`)
      .query({ effectiveFrom: today(), reason: 'Quarterly price list update' })
      .set(bearer(token))
      .set('Content-Type', 'text/csv')
      .send(csv);
    expect(done.status).toBe(200);
    expect(done.body.data.imported).toBe(1);
    const got = await call('get', `/products/${p.id}`);
    expect(got.body.data.packs[0].current).toMatchObject({ basePrice: 140, farmerPrice: 300, source: 'bulk' });
  });
});
