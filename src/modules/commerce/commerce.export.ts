import ExcelJS from 'exceljs';
import type { Response } from 'express';
import { AppError } from '../../shared/errors/AppError';
import { csvRow } from '../../utils/csv';
import { todayIst } from '../profiles/profiles.shared';

/** CSV (UTF-8 with BOM) / Excel exports of the admin commerce lists, ≤ 10 000 rows. */
export const MAX_EXPORT_ROWS = 10_000;

export function assertExportSize(count: number) {
  if (count > MAX_EXPORT_ROWS) {
    const message = `Too many rows to export (${count}). Narrow the filters to 10,000 rows or fewer.`;
    throw new AppError(422, 'VALIDATION_ERROR', message, [{ field: 'query', message }]);
  }
}

const IST = { timeZone: 'Asia/Kolkata' } as const;
/** dd/mm/yyyy HH:mm (IST). */
export const istDateTime = (d: Date | null | undefined) =>
  d
    ? `${d.toLocaleDateString('en-GB', { ...IST, day: '2-digit', month: '2-digit', year: 'numeric' })} ${d.toLocaleTimeString('en-GB', {
        ...IST,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })}`
    : '';

export async function sendExport(
  res: Response,
  format: 'csv' | 'xlsx',
  baseName: string,
  header: string[],
  rows: (string | number | null)[][],
) {
  const name = `${baseName}-${todayIst().replace(/-/g, '')}.${format}`;
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Cache-Control', 'no-store');
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send('﻿' + csvRow(header) + rows.map(csvRow).join(''));
    return;
  }
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(baseName.slice(0, 31));
  ws.addRow(header);
  for (const r of rows) ws.addRow(r);
  ws.getRow(1).font = { bold: true };
  ws.columns.forEach((c) => (c.width = 20));
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(Buffer.from(await wb.xlsx.writeBuffer()));
}
