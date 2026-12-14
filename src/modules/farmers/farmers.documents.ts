import type { FarmerDocument, FarmerDocumentType, StoredFile } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService } from '../files/files.service';
import { todayIst } from '../profiles/profiles.shared';
import { DOCUMENT_FILE_REF, ENTITY, FarmerAudit, findLive, people, personOf, type Person } from './farmers.shared';
import type { DocumentInput } from './farmers.validator';

/**
 * Farm Location & Documents tab (Admin Panel §6.1): soil reports, product bills and farm & crop photos, one row
 * per file. The upload purpose equals the document type. Files are attached with refType farmer_document and
 * refId = the farmer id. Documents the farmer hid in the app are still listed here (hiddenByFarmerAt).
 */
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const asDate = (v: string | null | undefined) => (v ? new Date(`${v}T00:00:00Z`) : null);

function toDto(d: FarmerDocument, files: Map<string, StoredFile>, users: Map<string, Person>) {
  const f = files.get(d.fileKey);
  return {
    id: d.id,
    type: d.type,
    fileKey: d.fileKey,
    fileName: f?.originalName ?? d.fileKey.split('/').pop()!,
    mimeType: f?.mimeType ?? '',
    sizeBytes: f?.sizeBytes ?? 0,
    uploadDate: day(d.uploadDate)!,
    reportDate: day(d.reportDate),
    labName: d.labName,
    purchaseDate: day(d.purchaseDate),
    note: d.note,
    uploadedBy: personOf(users, d.uploadedById),
    uploadedByFarmer: d.uploadedByFarmer,
    hiddenByFarmerAt: d.hiddenByFarmerAt,
    createdAt: d.createdAt,
  };
}

async function dtos(rows: FarmerDocument[]) {
  const [files, users] = await Promise.all([
    prisma.storedFile.findMany({ where: { key: { in: rows.map((r) => r.fileKey) } } }),
    people(rows.map((r) => r.uploadedById)),
  ]);
  const byKey = new Map(files.map((f) => [f.key, f]));
  return rows.map((r) => toDto(r, byKey, users));
}

export const farmerDocumentsService = {
  async list(access: AccessContext, farmerId: string, type?: FarmerDocumentType) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:view', f.createdById);
    const rows = await prisma.farmerDocument.findMany({
      where: { farmerId, ...(type ? { type } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return dtos(rows);
  },

  async add(access: AccessContext, farmerId: string, input: DocumentInput, client: ClientInfo) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:edit', f.createdById);
    // One upload shares its date and time (the timeline shows it as one event).
    const now = new Date();
    const uploadDate = asDate(todayIst(now))!;
    const rows = await prisma.$transaction(async (tx) => {
      await filesService.attach(access, input.fileKeys, [input.type], { type: DOCUMENT_FILE_REF, id: farmerId }, tx);
      const created: FarmerDocument[] = [];
      for (const fileKey of input.fileKeys) {
        created.push(
          await tx.farmerDocument.create({
            data: {
              farmerId,
              type: input.type,
              fileKey,
              uploadDate,
              reportDate: asDate(input.reportDate),
              labName: input.labName ?? null,
              purchaseDate: asDate(input.purchaseDate),
              note: input.note ?? null,
              uploadedById: access.userId,
              createdAt: now,
            },
          }),
        );
      }
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.DOCUMENTS_ADDED,
          entityType: ENTITY,
          entityId: farmerId,
          newValues: { type: input.type, count: created.length, fileKeys: input.fileKeys },
          client,
        },
        tx,
      );
      return created;
    });
    return dtos(rows);
  },
};
