import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService, registerFileAccess } from '../files/files.service';
import type { CropInput, StageInput, UpdateCropInput, VarietyInput } from './crops.validator';

/** Crop master with its varieties and stages. Values are deactivated, never deleted (Admin Panel §1.5). */
const ENTITY = 'crop';
export const CropAudit = {
  CREATED: 'CROP_CREATED',
  UPDATED: 'CROP_UPDATED',
  STATUS_CHANGED: 'CROP_STATUS_CHANGED',
  VARIETY_SAVED: 'CROP_VARIETY_SAVED',
  STAGE_SAVED: 'CROP_STAGE_SAVED',
} as const;

registerFileAccess(ENTITY, async () => true);

const include = {
  varieties: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] },
  stages: { orderBy: [{ startDay: 'asc' }] },
  schedules: { where: { status: { in: ['DRAFT', 'PUBLISHED'] } }, select: { id: true, version: true, status: true } },
} satisfies Prisma.CropInclude;

async function findCrop(id: string) {
  const c = await prisma.crop.findUnique({ where: { id }, include });
  if (!c) throw new NotFoundError('Crop');
  return c;
}

async function assertNameFree(name: string, selfId?: string) {
  const other = await prisma.crop.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(selfId ? { id: { not: selfId } } : {}) },
  });
  if (other) throw new ConflictError(`Crop "${name}" already exists`);
}

/** Active stages of a crop may not overlap. */
function assertNoOverlap(
  stages: { id: string; name: string; startDay: number; endDay: number; isActive: boolean }[],
  next: { id?: string; startDay: number; endDay: number },
) {
  const clash = stages.find((s) => s.isActive && s.id !== next.id && s.startDay <= next.endDay && next.startDay <= s.endDay);
  if (clash)
    throw new BadRequestError(`Days ${next.startDay}–${next.endDay} overlap stage ${clash.name} (${clash.startDay}–${clash.endDay})`);
}

function log(
  access: AccessContext,
  action: string,
  id: string,
  values: { oldValues?: object; newValues?: object },
  client: ClientInfo,
  tx: Prisma.TransactionClient,
) {
  return auditService.log(
    { actorId: access.userId, action, entityType: ENTITY, entityId: id, ...values, client } as Parameters<typeof auditService.log>[0],
    tx,
  );
}

export const cropsService = {
  async list(q: { search?: string; status?: 'active' | 'inactive'; sort?: 'order' | 'newest' }) {
    return prisma.crop.findMany({
      where: {
        ...(q.status ? { isActive: q.status === 'active' } : {}),
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
      },
      include,
      orderBy: q.sort === 'newest' ? [{ createdAt: 'desc' }, { id: 'desc' }] : [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  },

  get: findCrop,

  async create(access: AccessContext, input: CropInput, client: ClientInfo) {
    await assertNameFree(input.name);
    const id = await prisma.$transaction(async (tx) => {
      const c = await tx.crop.create({
        data: { ...input, translations: input.translations, createdById: access.userId, updatedById: access.userId },
      });
      if (input.imageKey) await filesService.attach(access, [input.imageKey], ['CROP_IMAGE'], { type: ENTITY, id: c.id }, tx);
      await log(access, CropAudit.CREATED, c.id, { newValues: { name: c.name, isPerennial: c.isPerennial } }, client, tx);
      return c.id;
    });
    return findCrop(id);
  },

  async update(access: AccessContext, id: string, input: UpdateCropInput, client: ClientInfo) {
    const c = await findCrop(id);
    if (input.name && input.name.toLowerCase() !== c.name.toLowerCase()) await assertNameFree(input.name, id);
    const change = diff(c as unknown as Record<string, unknown>, input as Record<string, unknown>);
    if (!change.changed) return c;
    await prisma.$transaction(async (tx) => {
      await tx.crop.update({ where: { id }, data: { ...input, updatedById: access.userId } });
      if (input.imageKey && input.imageKey !== c.imageKey)
        await filesService.attach(access, [input.imageKey], ['CROP_IMAGE'], { type: ENTITY, id }, tx);
      await log(access, CropAudit.UPDATED, id, { oldValues: change.oldValues, newValues: change.newValues }, client, tx);
    });
    return findCrop(id);
  },

  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const c = await findCrop(id);
    if (c.isActive === isActive) return c;
    await prisma.$transaction(async (tx) => {
      await tx.crop.update({ where: { id }, data: { isActive, updatedById: access.userId } });
      await log(access, CropAudit.STATUS_CHANGED, id, { oldValues: { isActive: c.isActive }, newValues: { isActive } }, client, tx);
    });
    return findCrop(id);
  },

  // ── Varieties ──
  async saveVariety(
    access: AccessContext,
    cropId: string,
    varietyId: string | null,
    input: Partial<VarietyInput> & { isActive?: boolean },
    client: ClientInfo,
  ) {
    const c = await findCrop(cropId);
    const v = varietyId ? c.varieties.find((x) => x.id === varietyId) : null;
    if (varietyId && !v) throw new NotFoundError('Crop variety');
    if (input.name && c.varieties.some((x) => x.id !== varietyId && x.name.toLowerCase() === input.name!.toLowerCase()))
      throw new ConflictError(`${c.name} already has variety "${input.name}"`);
    await prisma.$transaction(async (tx) => {
      const saved = v
        ? await tx.cropVariety.update({ where: { id: v.id }, data: input })
        : await tx.cropVariety.create({
            data: { cropId, name: input.name!, translations: input.translations ?? {}, sortOrder: input.sortOrder ?? c.varieties.length },
          });
      await log(
        access,
        CropAudit.VARIETY_SAVED,
        cropId,
        {
          ...(v ? { oldValues: { name: v.name, isActive: v.isActive } } : {}),
          newValues: { varietyId: saved.id, name: saved.name, isActive: saved.isActive },
        },
        client,
        tx,
      );
    });
    return findCrop(cropId);
  },

  // ── Stages ──
  async saveStage(
    access: AccessContext,
    cropId: string,
    stageId: string | null,
    input: Partial<StageInput> & { isActive?: boolean },
    client: ClientInfo,
  ) {
    const c = await findCrop(cropId);
    const s = stageId ? c.stages.find((x) => x.id === stageId) : null;
    if (stageId && !s) throw new NotFoundError('Crop stage');
    if (input.name && c.stages.some((x) => x.id !== stageId && x.name.toLowerCase() === input.name!.toLowerCase()))
      throw new ConflictError(`${c.name} already has stage "${input.name}"`);
    const startDay = input.startDay ?? s?.startDay;
    const endDay = input.endDay ?? s?.endDay;
    if (startDay === undefined || endDay === undefined) throw new BadRequestError('Give the start and end day');
    if (endDay < startDay) throw new BadRequestError('End day must be on or after the start day');
    if (input.isActive ?? s?.isActive ?? true) assertNoOverlap(c.stages, { id: stageId ?? undefined, startDay, endDay });
    await prisma.$transaction(async (tx) => {
      const saved = s
        ? await tx.cropStage.update({ where: { id: s.id }, data: input })
        : await tx.cropStage.create({ data: { cropId, name: input.name!, translations: input.translations ?? {}, startDay, endDay } });
      await log(
        access,
        CropAudit.STAGE_SAVED,
        cropId,
        {
          ...(s ? { oldValues: { name: s.name, startDay: s.startDay, endDay: s.endDay, isActive: s.isActive } } : {}),
          newValues: { stageId: saved.id, name: saved.name, startDay: saved.startDay, endDay: saved.endDay, isActive: saved.isActive },
        },
        client,
        tx,
      );
    });
    return findCrop(cropId);
  },
};
