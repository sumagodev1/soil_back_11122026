import ExcelJS from 'exceljs';
import type { PackUnit } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { BadRequestError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { cellText, parseCsv } from '../locations/locations.import';
import { todayIst } from '../profiles/profiles.shared';
import { packPricing, priceWarnings, pricingTiers, type PricingTier } from './products.pricing';
import { packLabel, savePriceVersion } from './products.service';
import { PACK_UNITS } from './products.validator';

/**
 * Bulk Price Upload (Admin Panel §7.6): download the template (every product pack with its current prices),
 * change prices, upload the .xlsx / .csv, see row and column errors and warnings, then import the valid
 * rows with one Effective From and reason. One row = one pack size (decision C3 placeholder).
 */
const FIXED = ['Product ID', 'Product Name', 'Category', 'Pack Size', 'Unit', 'Base Price'] as const;
const FARMER = 'Farmer Selling Price';
export const MAX_ROWS = 5000;

const columns = (tiers: PricingTier[]) => [...FIXED, ...tiers.map((t) => t.label), FARMER];

export async function buildPriceTemplate(): Promise<Buffer> {
  const tiers = await pricingTiers();
  const products = await prisma.product.findMany({
    include: { category: { select: { name: true } }, packs: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
    orderBy: { name: 'asc' },
  });
  const pricing = await packPricing(
    products.flatMap((p) => p.packs.map((k) => k.id)),
    tiers,
  );
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Prices');
  ws.addRow(columns(tiers));
  for (const p of products)
    for (const k of p.packs) {
      const cur = pricing.get(k.id)?.current;
      const role = new Map(cur?.rolePrices.map((r) => [r.tierId, r.price]) ?? []);
      ws.addRow([
        p.code,
        p.name,
        p.category.name,
        Number(k.sizeValue),
        k.unit,
        cur?.basePrice ?? null,
        ...tiers.map((t) => role.get(t.id) ?? null),
        cur?.farmerPrice ?? null,
      ]);
    }
  ws.getRow(1).font = { bold: true };
  ws.columns.forEach((c) => (c.width = 18));
  ws.views = [{ state: 'frozen', ySplit: 1, xSplit: 2 }];
  const help = wb.addWorksheet('How to fill');
  [
    ['One row per product pack size. Product ID, Pack Size and Unit find the pack; Name and Category are only for reading.'],
    [`Unit: ${PACK_UNITS.join(', ')}.`],
    ['Prices in ₹, more than 0, at most 2 decimals. Fill every price column of a row you keep.'],
    ['Delete rows you do not want to change. Effective From and the reason are chosen when importing.'],
    ['A tier price lower than a higher tier, or a Farmer Selling Price lower than a tier price, is a warning, not an error.'],
  ].forEach((r) => help.addRow(r));
  help.getColumn(1).width = 110;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

interface CellError {
  column: string;
  message: string;
}
export interface PriceRow {
  row: number;
  productCode: string;
  productName: string;
  pack: string;
  status: 'valid' | 'error';
  errors: CellError[];
  warnings: string[];
  /** Filled when valid. */
  productId?: string;
  packId?: string;
  basePrice?: number;
  farmerPrice?: number;
  rolePrices?: { tierId: string; price: number }[];
}

async function readTable(file: Buffer, cols: string[]) {
  if (!file?.length) throw new BadRequestError('Upload the filled template (.xlsx or .csv)');
  let table: string[][];
  if (file[0] === 0x50 && file[1] === 0x4b) {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(file as unknown as ArrayBuffer);
    } catch {
      throw new BadRequestError('The file could not be read as an Excel workbook');
    }
    const ws = wb.worksheets[0];
    if (!ws) throw new BadRequestError('The workbook has no sheet');
    table = [];
    ws.eachRow({ includeEmpty: true }, (r, n) => {
      table[n - 1] = cols.map((_, i) => cellText(r.getCell(i + 1).value));
    });
  } else table = parseCsv(file.toString('utf8').replace(/^﻿/, ''));
  const header = (table[0] ?? []).map((h) => (h ?? '').trim().toLowerCase());
  if (cols.some((c, i) => header[i] !== c.toLowerCase()))
    throw new BadRequestError(`The first row must be the current template header: ${cols.join(', ')}. Download the template again.`);
  const rows = table
    .slice(1)
    .map((cells, i) => ({ row: i + 2, cells: cols.map((_, c) => (cells?.[c] ?? '').trim()) }))
    .filter((r) => r.cells.some(Boolean));
  if (!rows.length) throw new BadRequestError('The file has no data rows');
  if (rows.length > MAX_ROWS) throw new BadRequestError(`At most ${MAX_ROWS} rows per file; this one has ${rows.length}`);
  return rows;
}

function parseMoney(v: string, column: string, errors: CellError[]) {
  const n = Number(v.replace(/[₹,\s]/g, ''));
  if (!v) errors.push({ column, message: 'Required' });
  else if (!Number.isFinite(n) || n <= 0) errors.push({ column, message: 'Must be a number more than 0' });
  else if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) errors.push({ column, message: 'At most 2 decimals' });
  else return Math.round(n * 100) / 100;
  return undefined;
}

export async function analysePrices(file: Buffer) {
  const tiers = await pricingTiers();
  const cols = columns(tiers);
  const rows = await readTable(file, cols);
  const codes = [...new Set(rows.map((r) => r.cells[0]!.toUpperCase()).filter(Boolean))];
  const products = await prisma.product.findMany({ where: { code: { in: codes } }, include: { packs: true } });
  const byCode = new Map(products.map((p) => [p.code.toUpperCase(), p]));
  const seen = new Map<string, number>();
  const out: PriceRow[] = rows.map(({ row, cells }) => {
    const errors: CellError[] = [];
    const [code, name, , size, unitRaw] = cells as string[];
    const unit = unitRaw!.toUpperCase() as PackUnit;
    const product = byCode.get(code!.toUpperCase());
    if (!code) errors.push({ column: 'Product ID', message: 'Required' });
    else if (!product) errors.push({ column: 'Product ID', message: `No product ${code}` });
    const sizeValue = Number(size);
    if (!size || !Number.isFinite(sizeValue) || sizeValue <= 0) errors.push({ column: 'Pack Size', message: 'A number more than 0' });
    if (!PACK_UNITS.includes(unit)) errors.push({ column: 'Unit', message: `One of ${PACK_UNITS.join(', ')}` });
    const pack = product?.packs.find((k) => Number(k.sizeValue) === sizeValue && k.unit === unit);
    if (product && !errors.some((e) => e.column !== 'Product ID') && !pack)
      errors.push({ column: 'Pack Size', message: `${product.code} has no ${size} ${unit} pack` });
    else if (pack && !pack.isActive) errors.push({ column: 'Pack Size', message: 'This pack size is inactive' });
    if (pack) {
      const first = seen.get(pack.id);
      if (first) errors.push({ column: 'Pack Size', message: `Same pack as row ${first}` });
      else seen.set(pack.id, row);
    }
    const basePrice = parseMoney(cells[5]!, 'Base Price', errors);
    const rolePrices = tiers.map((t, i) => ({ tierId: t.id, price: parseMoney(cells[6 + i]!, t.label, errors) }));
    const farmerPrice = parseMoney(cells[6 + tiers.length]!, FARMER, errors);
    const base: PriceRow = {
      row,
      productCode: code!,
      productName: product?.name ?? name!,
      pack: pack ? packLabel(pack) : `${size} ${unitRaw}`.trim(),
      status: errors.length ? 'error' : 'valid',
      errors,
      warnings: [],
    };
    if (errors.length) return base;
    const set = { basePrice: basePrice!, farmerPrice: farmerPrice!, rolePrices: rolePrices as { tierId: string; price: number }[] };
    return { ...base, ...set, productId: product!.id, packId: pack!.id, warnings: priceWarnings(set, tiers) };
  });
  const valid = out.filter((r) => r.status === 'valid').length;
  return {
    columns: cols,
    rows: out,
    summary: { total: out.length, valid, errors: out.length - valid, warnings: out.filter((r) => r.warnings.length).length },
  };
}

/** Imports the valid rows (error rows are skipped) in one transaction, all with the same Effective From and reason. */
export async function commitPrices(access: AccessContext, file: Buffer, effectiveFrom: string, reason: string, client: ClientInfo) {
  if (effectiveFrom < todayIst()) throw new BadRequestError('Effective From must be today or later');
  const analysis = await analysePrices(file);
  const valid = analysis.rows.filter((r) => r.status === 'valid');
  if (!valid.length) throw new BadRequestError('No valid rows to import');
  const tiers = await pricingTiers();
  const packs = await prisma.productPack.findMany({ where: { id: { in: valid.map((r) => r.packId!) } } });
  const packById = new Map(packs.map((k) => [k.id, k]));
  await prisma.$transaction(
    async (tx) => {
      for (const r of valid)
        await savePriceVersion(
          access,
          {
            productId: r.productId!,
            pack: packById.get(r.packId!)!,
            tiers,
            input: { effectiveFrom, reason, basePrice: r.basePrice!, farmerPrice: r.farmerPrice!, rolePrices: r.rolePrices! },
            source: 'bulk',
          },
          client,
          tx,
        );
    },
    { timeout: 120_000 },
  );
  return { ...analysis, imported: valid.length };
}
