import ExcelJS from 'exceljs';
import { csvCell } from '../../utils/csv';
import { istDateTime } from '../commerce/commerce.export';
import type { Cell, Column, Row, SummaryItem } from './reports.catalog';

/**
 * Report files (step 20). CSV: UTF-8 with BOM, header = column labels, IST date-times "DD/MM/YYYY HH:mm", dates
 * "DD/MM/YYYY", money 2 decimals, percent 1 decimal, durations "h m", Yes / No, status labels; text cells starting
 * with = + - @ are prefixed with ' (formula injection). XLSX: sheet "Report" (bold frozen header, numbers as numbers,
 * dates as dates) and sheet "Summary".
 */
export interface FileInput {
  title: string;
  columns: Column[];
  rows: Row[];
  summary: SummaryItem[];
  period: { from: string | null; to: string | null };
  /** Human filters: "Label: value". */
  filters: string[];
  generatedAt: Date;
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const CSV_MIME = 'text/csv';

const dmy = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;
const toDate = (v: Cell | undefined) => (v instanceof Date ? v : typeof v === 'string' ? new Date(v) : null);
export const hm = (sec: number) => `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;

/** A cell as text (CSV and the XLSX text columns). */
export function textOf(c: Column, v: Cell | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  switch (c.kind) {
    case 'datetime': {
      const d = toDate(v);
      return d && !Number.isNaN(d.getTime()) ? istDateTime(d) : String(v);
    }
    case 'date':
      return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
        ? dmy(v)
        : v instanceof Date
          ? dmy(v.toISOString().slice(0, 10))
          : String(v);
    case 'money':
      return Number(v).toFixed(2);
    case 'percent':
      return Number(v).toFixed(1);
    case 'number':
      return String(Number(v));
    case 'duration':
      return hm(Number(v));
    case 'boolean':
      return v ? 'Yes' : 'No';
    case 'status':
      return c.labels?.[String(v)] ?? String(v);
    default:
      return String(v);
  }
}

const NUMERIC = new Set(['money', 'percent', 'number']);

export function csvBytes(input: FileInput): Buffer {
  const line = (cells: string[]) => cells.join(',') + '\r\n';
  let out = '﻿' + line(input.columns.map((c) => csvCell(c.label)));
  for (const r of input.rows) {
    out += line(
      input.columns.map((c) => {
        const t = textOf(c, r[c.key]);
        // Numbers are written as numbers (a negative amount is not a formula); everything else is escaped.
        return NUMERIC.has(c.kind) ? t : csvCell(t);
      }),
    );
  }
  return Buffer.from(out, 'utf8');
}

const FORMAT: Partial<Record<Column['kind'], string>> = {
  money: '#,##0.00',
  percent: '0.0',
  number: '0',
  date: 'dd/mm/yyyy',
  datetime: 'dd/mm/yyyy hh:mm',
};
/** The IST wall-clock time as a "naive" date for Excel (Excel has no time zones). */
const istWall = (d: Date) => new Date(d.getTime() + 330 * 60_000);

function xlsxValue(c: Column, v: Cell | undefined): ExcelJS.CellValue {
  if (v === null || v === undefined || v === '') return null;
  if (NUMERIC.has(c.kind)) return Number(v);
  if (c.kind === 'date') return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : textOf(c, v);
  if (c.kind === 'datetime') {
    const d = toDate(v);
    return d && !Number.isNaN(d.getTime()) ? istWall(d) : String(v);
  }
  return textOf(c, v);
}

export async function xlsxBytes(input: FileInput): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.created = input.generatedAt;
  const ws = wb.addWorksheet('Report', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = input.columns.map((c) => ({ header: c.label, key: c.key, style: FORMAT[c.kind] ? { numFmt: FORMAT[c.kind] } : {} }));
  ws.getRow(1).font = { bold: true };
  const widths = input.columns.map((c) => Math.max(10, c.label.length + 2));
  for (const r of input.rows) {
    ws.addRow(input.columns.map((c) => xlsxValue(c, r[c.key])));
    input.columns.forEach((c, i) => {
      widths[i] = Math.max(widths[i]!, Math.min(60, textOf(c, r[c.key]).length + 2));
    });
  }
  ws.columns.forEach((col, i) => {
    col.width = Math.min(60, widths[i]!);
  });

  const sum = wb.addWorksheet('Summary');
  const period =
    input.period.from || input.period.to
      ? `${input.period.from ? dmy(input.period.from) : '…'} – ${input.period.to ? dmy(input.period.to) : '…'}`
      : 'All dates';
  sum.addRow(['Title', input.title]);
  sum.addRow(['Period', period]);
  sum.addRow(['Filters', input.filters.length ? input.filters.join('; ') : 'None']);
  sum.addRow(['Generated at', istDateTime(input.generatedAt)]);
  sum.addRow(['Rows', input.rows.length]);
  for (const s of input.summary) {
    const row = sum.addRow([s.label, s.value]);
    if (s.kind === 'money') row.getCell(2).numFmt = '#,##0.00';
    if (s.kind === 'percent') row.getCell(2).numFmt = '0.0';
  }
  sum.getColumn(1).font = { bold: true };
  sum.getColumn(1).width = 24;
  sum.getColumn(2).width = 60;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** `<type-kebab>-<from yyyymmdd>-<to yyyymmdd>.<ext>` (without dates: `<type-kebab>-<today yyyymmdd>.<ext>`). */
export function reportFileName(type: string, from: string | null, to: string | null, today: string, ext: 'csv' | 'xlsx') {
  const kebab = type.toLowerCase().replace(/_/g, '-');
  const d = (s: string) => s.replace(/-/g, '');
  return from && to ? `${kebab}-${d(from)}-${d(to)}.${ext}` : `${kebab}-${d(today)}.${ext}`;
}
