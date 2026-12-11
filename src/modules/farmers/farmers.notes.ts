import type { FarmerPrivateNote } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { FarmerAudit, findLive, NOTE_ENTITY, people, personOf, type Person } from './farmers.shared';

/**
 * Private Notes (Admin Panel §6.1): admin-only notes about a farmer, protected by the separate RBAC module
 * farmer_notes (view / create / edit). Stored apart from the farmer and never returned by the farmer
 * endpoints or any app API. No delete; an edit keeps the previous text as a version. OWN scope = own notes.
 */
function canEdit(access: AccessContext, n: FarmerPrivateNote) {
  const scope = access.scopeOf('farmer_notes:edit');
  return scope === 'ALL' || (scope === 'OWN' && n.createdById === access.userId);
}

function toDto(access: AccessContext, n: FarmerPrivateNote, users: Map<string, Person>) {
  return {
    id: n.id,
    body: n.body,
    createdBy: personOf(users, n.createdById),
    createdAt: n.createdAt,
    updatedBy: personOf(users, n.updatedById ?? n.createdById),
    updatedAt: n.updatedAt,
    edited: n.updatedById !== null,
    canEdit: canEdit(access, n),
  };
}

async function one(access: AccessContext, n: FarmerPrivateNote) {
  return toDto(access, n, await people([n.createdById, n.updatedById]));
}

/** The note of this (live) farmer, or 404. */
async function findNote(farmerId: string, noteId: string) {
  await findLive(farmerId);
  const n = await prisma.farmerPrivateNote.findUnique({ where: { id: noteId } });
  if (!n || n.farmerId !== farmerId) throw new NotFoundError('Note');
  return n;
}

export const farmerNotesService = {
  async list(access: AccessContext, farmerId: string) {
    await findLive(farmerId);
    const rows = await prisma.farmerPrivateNote.findMany({
      where: { farmerId, ...ownershipFilter(access, 'farmer_notes:view') },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const users = await people(rows.flatMap((r) => [r.createdById, r.updatedById]));
    return rows.map((r) => toDto(access, r, users));
  },

  async create(access: AccessContext, farmerId: string, body: string, client: ClientInfo) {
    await findLive(farmerId);
    const n = await prisma.$transaction(async (tx) => {
      const note = await tx.farmerPrivateNote.create({ data: { farmerId, body, createdById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.NOTE_ADDED,
          entityType: NOTE_ENTITY,
          entityId: note.id,
          newValues: { farmerId, body },
          client,
        },
        tx,
      );
      return note;
    });
    return one(access, n);
  },

  async update(
    access: AccessContext,
    farmerId: string,
    noteId: string,
    input: { body: string; expectedUpdatedAt?: string },
    client: ClientInfo,
  ) {
    const n = await findNote(farmerId, noteId);
    assertOwnership(access, 'farmer_notes:edit', n.createdById);
    const saved = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_farmer_private_notes WHERE id = ${noteId}::uuid FOR UPDATE`;
      const cur = await tx.farmerPrivateNote.findUniqueOrThrow({ where: { id: noteId } });
      if (input.expectedUpdatedAt && cur.updatedAt.getTime() !== new Date(input.expectedUpdatedAt).getTime())
        throw new ConflictError('This note changed since you opened it. Reload it and check the changes first.');
      if (cur.body === input.body) return cur;
      await tx.farmerPrivateNoteVersion.create({ data: { noteId, body: cur.body, editedById: access.userId } });
      const updated = await tx.farmerPrivateNote.update({ where: { id: noteId }, data: { body: input.body, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.NOTE_EDITED,
          entityType: NOTE_ENTITY,
          entityId: noteId,
          oldValues: { body: cur.body },
          newValues: { farmerId, body: input.body },
          client,
        },
        tx,
      );
      return updated;
    });
    return one(access, saved);
  },

  /** Earlier texts of a note, newest first. */
  async versions(access: AccessContext, farmerId: string, noteId: string) {
    const n = await findNote(farmerId, noteId);
    assertOwnership(access, 'farmer_notes:view', n.createdById);
    const rows = await prisma.farmerPrivateNoteVersion.findMany({ where: { noteId }, orderBy: [{ editedAt: 'desc' }, { id: 'desc' }] });
    const users = await people(rows.map((r) => r.editedById));
    return rows.map((r) => ({ id: r.id, body: r.body, editedBy: personOf(users, r.editedById), editedAt: r.editedAt }));
  },
};
