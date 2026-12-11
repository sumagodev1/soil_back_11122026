import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import type { LocationLevel } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { LEVEL_LABEL } from './locations.rules';

/**
 * Location Master import (Admin Panel §4.3): download the template, upload it, see a row-by-row preview,
 * then import the valid rows. Each row is a path State → (Division) → District → Taluka → Village; missing
 * places along the path are created, existing ones are reused (matched by name under the same parent,
 * ignoring case). Village LGD code and coordinates fill in or update an existing village.
 */

export const IMPORT_COLUMNS = ['State', 'Division', 'District', 'Taluka', 'Village', 'Village LGD Code', 'Latitude', 'Longitude'] as const;
const PATH: { col: number; level: LocationLevel }[] = [
  { col: 0, level: 'STATE' },
  { col: 1, level: 'DIVISION' },
  { col: 2, level: 'DISTRICT' },
  { col: 3, level: 'TALUKA' },
  { col: 4, level: 'VILLAGE' },
];
export const MAX_IMPORT_ROWS = 20000;

export type RowStatus = 'new' | 'update' | 'unchanged' | 'error';
export interface RowResult {
  row: number;
  path: string;
  status: RowStatus;
  /** Places this row adds (some may be shared with other rows). */
  creates: string[];
  errors: string[];
}
export interface ImportResult {
  rows: RowResult[];
  summary: {
    total: number;
    valid: number;
    errors: number;
    create: Record<LocationLevel, number>;
    updateVillages: number;
  };
}

// ── Template ─────────────────────────────────────────────────────────────────
export async function buildTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Locations');
  ws.addRow([...IMPORT_COLUMNS]);
  ws.addRow(['Maharashtra', 'Pune Division', 'Pune', 'Haveli', 'Wagholi', '556677', 18.5808, 73.9787]);
  ws.addRow(['Maharashtra', '', 'Satara', 'Karad', '', '', '', '']);
  ws.getRow(1).font = { bold: true };
  ws.columns.forEach((c) => (c.width = 20));
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  const help = wb.addWorksheet('How to fill');
  [
    ['One row per place. Fill the path from the State down to the deepest level you are adding.'],
    ['State is required. Division is optional (leave it empty when the District sits directly under the State).'],
    ['A Village needs its Taluka, and a Taluka needs its District.'],
    ['Places that already exist are matched by name under the same parent, ignoring case, and reused.'],
    ['Village LGD Code: digits only, optional. Latitude / Longitude: decimal degrees, both or neither, villages only.'],
    ['Delete the two example rows before uploading. Up to 20,000 rows per file. .xlsx or .csv.'],
  ].forEach((r) => help.addRow(r));
  help.getColumn(1).width = 110;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ── Reading the file ─────────────────────────────────────────────────────────
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    const o = v as { text?: unknown; result?: unknown; richText?: { text: string }[] };
    if (o.richText)
      return o.richText
        .map((t) => t.text)
        .join('')
        .trim();
    if (o.text !== undefined) return String(o.text).trim();
    if (o.result !== undefined) return String(o.result).trim();
  }
  return String(v).trim();
}

/** Simple CSV: commas, double-quoted fields with "" escapes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') ((field += '"'), i++);
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') (row.push(field), (field = ''));
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field || row.length) (row.push(field), rows.push(row));
  return rows.map((r) => r.map((c) => c.trim()));
}

/** Data rows with their sheet row number. The first row must be the template header. */
export async function readRows(file: Buffer): Promise<{ row: number; cells: string[] }[]> {
  if (!file?.length) throw new BadRequestError('Upload the filled template (.xlsx or .csv)');
  let table: string[][];
  if (file[0] === 0x50 && file[1] === 0x4b) {
    // .xlsx is a zip ("PK")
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
      table[n - 1] = IMPORT_COLUMNS.map((_, i) => cellText(r.getCell(i + 1).value));
    });
  } else {
    table = parseCsv(file.toString('utf8').replace(/^﻿/, ''));
  }
  const header = (table[0] ?? []).map((h) => (h ?? '').toLowerCase());
  if (IMPORT_COLUMNS.some((c, i) => header[i] !== c.toLowerCase())) {
    throw new BadRequestError(`The first row must be the template header: ${IMPORT_COLUMNS.join(', ')}`);
  }
  const rows = table
    .slice(1)
    .map((cells, i) => ({ row: i + 2, cells: IMPORT_COLUMNS.map((_, c) => (cells?.[c] ?? '').trim()) }))
    .filter((r) => r.cells.some(Boolean));
  if (!rows.length) throw new BadRequestError('The file has no data rows');
  if (rows.length > MAX_IMPORT_ROWS) throw new BadRequestError(`At most ${MAX_IMPORT_ROWS} rows per file; this one has ${rows.length}`);
  return rows;
}

// ── Analysis (shared by preview and import) ──────────────────────────────────
interface Node {
  id: string;
  parentId: string | null;
  level: LocationLevel;
  name: string;
  isActive: boolean;
  code: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Created by this import. */
  isNew: boolean;
}

interface Plan {
  result: ImportResult;
  create: Node[];
  updates: { id: string; code?: string | null; latitude?: number; longitude?: number }[];
}

async function analyse(rows: { row: number; cells: string[] }[]): Promise<Plan> {
  const live = await prisma.location.findMany({
    where: { deletedAt: null },
    select: { id: true, parentId: true, level: true, name: true, isActive: true, code: true, latitude: true, longitude: true },
  });
  const key = (parentId: string | null, name: string) => `${parentId ?? 'root'}|${name.toLowerCase()}`;
  const byKey = new Map<string, Node>();
  const villageCodes = new Map<string, string>(); // code → village id
  for (const l of live) {
    byKey.set(key(l.parentId, l.name), {
      ...l,
      latitude: l.latitude === null ? null : Number(l.latitude),
      longitude: l.longitude === null ? null : Number(l.longitude),
      isNew: false,
    });
    if (l.level === 'VILLAGE' && l.code) villageCodes.set(l.code, l.id);
  }

  const results: RowResult[] = [];
  const needed = new Set<string>(); // ids of new nodes used by valid rows
  const updates = new Map<string, Plan['updates'][number]>();
  const seenVillage = new Map<string, number>(); // village id → first row

  for (const { row, cells } of rows) {
    const errors: string[] = [];
    const [, , , , , rawCode, rawLat, rawLng] = cells;
    const names = PATH.map((p) => cells[p.col]!);
    const deepest = Math.max(...PATH.map((p, i) => (names[i] ? i : -1)));
    const path = names.filter(Boolean).join(' › ');
    if (!names[0]) errors.push('State is required');
    if (names[3] && !names[2]) errors.push('A Taluka needs its District');
    if (names[4] && !names[3]) errors.push('A Village needs its Taluka');
    if (deepest === 1) errors.push('Add the District under the Division (a row cannot stop at a Division without a District)');
    for (const [i, n] of names.entries())
      if (n && (n.length < 2 || n.length > 100)) errors.push(`${LEVEL_LABEL[PATH[i]!.level]} name must be 2–100 characters`);
    const isVillage = !!names[4];
    const code = rawCode || null;
    if (code && (!/^\d{1,20}$/.test(code) || !isVillage))
      errors.push(isVillage ? 'LGD code: digits only, up to 20' : 'LGD code is for villages only');
    let lat: number | null = null;
    let lng: number | null = null;
    if (rawLat || rawLng) {
      lat = Number(rawLat);
      lng = Number(rawLng);
      if (!isVillage) errors.push('Coordinates are for villages only');
      else if (!rawLat || !rawLng) errors.push('Give both latitude and longitude, or neither');
      else if (!Number.isFinite(lat) || lat < -90 || lat > 90) errors.push('Latitude must be between -90 and 90');
      else if (!Number.isFinite(lng) || lng < -180 || lng > 180) errors.push('Longitude must be between -180 and 180');
    }

    const creates: string[] = [];
    const uses: string[] = [];
    let parent = null as Node | null;
    if (!errors.length) {
      for (const [i, p] of PATH.entries()) {
        const n = names[i];
        if (!n) continue;
        let node = byKey.get(key(parent?.id ?? null, n));
        if (node && node.level !== p.level) {
          errors.push(`"${node.name}" already exists here as a ${LEVEL_LABEL[node.level]}, not a ${LEVEL_LABEL[p.level]}`);
          break;
        }
        if (node && !node.isNew && !node.isActive) {
          errors.push(`${LEVEL_LABEL[p.level]} "${node.name}" is inactive. Activate it first.`);
          break;
        }
        if (!node) {
          node = {
            id: randomUUID(),
            parentId: parent?.id ?? null,
            level: p.level,
            name: n,
            isActive: true,
            code: null,
            latitude: null,
            longitude: null,
            isNew: true,
          };
          byKey.set(key(node.parentId, n), node);
        }
        if (node.isNew) {
          uses.push(node.id);
          creates.push(`${LEVEL_LABEL[p.level]} ${n}`);
        }
        parent = node;
      }
    }

    let status: RowStatus = 'error';
    if (!errors.length && parent) {
      const village = isVillage ? parent : null;
      if (village) {
        const first = seenVillage.get(village.id);
        if (first) errors.push(`Same village as row ${first}`);
        else seenVillage.set(village.id, row);
        const holder = code ? villageCodes.get(code) : undefined;
        if (code && holder && holder !== village.id) errors.push(`LGD code ${code} already belongs to another village`);
      }
      if (!errors.length) {
        if (village && code) villageCodes.set(code, village.id);
        if (village?.isNew) {
          village.code = code;
          if (lat !== null) ((village.latitude = lat), (village.longitude = lng));
        }
        const change =
          village && !village.isNew
            ? {
                ...(code && code !== village.code ? { code } : {}),
                ...(lat !== null && (lat !== village.latitude || lng !== village.longitude) ? { latitude: lat, longitude: lng! } : {}),
              }
            : {};
        if (Object.keys(change).length) updates.set(village!.id, { id: village!.id, ...change });
        status = creates.length ? 'new' : Object.keys(change).length ? 'update' : 'unchanged';
        uses.forEach((id) => needed.add(id));
      }
    }
    results.push({ row, path, status: errors.length ? 'error' : status, creates: errors.length ? [] : creates, errors });
  }

  const create = [...byKey.values()].filter((n) => n.isNew && needed.has(n.id));
  const count = (level: LocationLevel) => create.filter((n) => n.level === level).length;
  const valid = results.filter((r) => r.status !== 'error').length;
  return {
    result: {
      rows: results,
      summary: {
        total: results.length,
        valid,
        errors: results.length - valid,
        create: {
          STATE: count('STATE'),
          DIVISION: count('DIVISION'),
          DISTRICT: count('DISTRICT'),
          TALUKA: count('TALUKA'),
          VILLAGE: count('VILLAGE'),
        },
        updateVillages: updates.size,
      },
    },
    create,
    updates: [...updates.values()],
  };
}

export async function previewImport(file: Buffer): Promise<ImportResult> {
  return (await analyse(await readRows(file))).result;
}

/** Imports the valid rows of the same file in one transaction; rows with errors are skipped. */
export async function commitImport(access: AccessContext, file: Buffer, client: ClientInfo): Promise<ImportResult> {
  const plan = await analyse(await readRows(file));
  if (!plan.result.summary.valid) throw new BadRequestError('No valid rows to import');
  const ORDER: LocationLevel[] = ['STATE', 'DIVISION', 'DISTRICT', 'TALUKA', 'VILLAGE'];
  await prisma.$transaction(
    async (tx) => {
      for (const level of ORDER) {
        const data = plan.create
          .filter((n) => n.level === level)
          .map((n) => ({
            id: n.id,
            parentId: n.parentId,
            level: n.level,
            name: n.name,
            code: n.code,
            latitude: n.latitude,
            longitude: n.longitude,
            createdById: access.userId,
            updatedById: access.userId,
          }));
        for (let i = 0; i < data.length; i += 1000) await tx.location.createMany({ data: data.slice(i, i + 1000) });
      }
      for (const u of plan.updates) {
        const { id, ...data } = u;
        await tx.location.update({ where: { id }, data: { ...data, updatedById: access.userId } });
      }
      await auditService.log(
        {
          actorId: access.userId,
          action: 'LOCATIONS_IMPORTED',
          entityType: 'location',
          newValues: {
            ...plan.result.summary,
            skippedRows: plan.result.rows
              .filter((r) => r.status === 'error')
              .map((r) => r.row)
              .slice(0, 500),
          },
          client,
        },
        tx,
      );
    },
    { timeout: 120_000 },
  );
  return plan.result;
}
