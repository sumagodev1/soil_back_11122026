import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { notify } from '../notifications/notifications.engine';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { locationsService } from '../locations/locations.service';
import type { AddOtherVillageInput, CreateOtherVillageInput, ListOtherVillagesQuery } from './other-villages.validator';

const ENTITY = 'other_village';

export const OtherVillageAudit = {
  REQUESTED: 'OTHER_VILLAGE_REQUESTED',
  MAPPED: 'OTHER_VILLAGE_MAPPED',
  ADDED: 'OTHER_VILLAGE_ADDED',
  REJECTED: 'OTHER_VILLAGE_REJECTED',
} as const;

const include = {
  taluka: { select: { id: true, name: true, parent: { select: { name: true, parent: { select: { name: true } } } } } },
  village: { select: { id: true, name: true } },
  farmer: { select: { id: true, code: true, firstName: true, lastName: true } },
} satisfies Prisma.OtherVillageRequestInclude;

function toDto(r: Prisma.OtherVillageRequestGetPayload<{ include: typeof include }>) {
  const { taluka, farmer, ...rest } = r;
  return {
    ...rest,
    taluka: { id: taluka.id, name: taluka.name },
    talukaPath: [taluka.name, taluka.parent?.name, taluka.parent?.parent?.name].filter(Boolean).join(', '),
    farmer: farmer ? { id: farmer.id, code: farmer.code, name: [farmer.firstName, farmer.lastName].filter(Boolean).join(' ') } : null,
  };
}

async function findPending(id: string) {
  const r = await prisma.otherVillageRequest.findUnique({ where: { id } });
  if (!r) throw new NotFoundError('Request');
  if (r.status !== 'PENDING') throw new BadRequestError(`This request is already ${r.status.toLowerCase()}`);
  return r;
}

/** Every pending request with the same name in the same Taluka: one decision resolves them all. */
function sameGroup(r: { talukaId: string; name: string }) {
  return { talukaId: r.talukaId, status: 'PENDING' as const, name: { equals: r.name, mode: 'insensitive' as const } };
}

async function resolveGroup(
  access: AccessContext,
  r: { id: string; talukaId: string; name: string },
  status: 'MAPPED' | 'ADDED' | 'REJECTED',
  villageId: string | null,
  note: string | null,
  client: ClientInfo,
) {
  return prisma.$transaction(async (tx) => {
    const group = await tx.otherVillageRequest.findMany({ where: sameGroup(r), select: { id: true, farmerId: true } });
    await tx.otherVillageRequest.updateMany({
      where: { id: { in: group.map((g) => g.id) } },
      data: { status, villageId, ...(note ? { note } : {}), resolvedById: access.userId, resolvedAt: new Date() },
    });
    // Farmers waiting for this village get it now.
    const farmerIds = group.map((g) => g.farmerId).filter((x): x is string => !!x);
    if (villageId && farmerIds.length) {
      const farmers = await tx.farmerProfile.findMany({
        where: { id: { in: farmerIds }, deletedAt: null },
        select: { id: true, villageId: true },
      });
      for (const f of farmers) {
        if (f.villageId === villageId) continue;
        await tx.farmerProfile.update({ where: { id: f.id }, data: { villageId, updatedById: access.userId } });
        await auditService.log(
          {
            actorId: access.userId,
            action: 'FARMER_UPDATED',
            entityType: 'farmer',
            entityId: f.id,
            oldValues: { villageId: f.villageId },
            newValues: { villageId, reason: `"Other" village "${r.name}" resolved` },
            client,
          },
          tx,
        );
      }
    }
    if (villageId && farmerIds.length) {
      const v = await tx.location.findUniqueOrThrow({ where: { id: villageId }, select: { name: true } });
      const linked = await tx.farmerProfile.findMany({
        where: { id: { in: farmerIds }, deletedAt: null, userId: { not: null } },
        select: { userId: true, firstName: true },
      });
      const names = new Map(linked.map((f) => [f.userId!, f.firstName]));
      await notify(
        { template: 'VILLAGE_ADDED', userIds: [...names.keys()], vars: (u) => ({ name: names.get(u) ?? '', village: v.name }) },
        tx,
      );
    }
    const action =
      status === 'MAPPED' ? OtherVillageAudit.MAPPED : status === 'ADDED' ? OtherVillageAudit.ADDED : OtherVillageAudit.REJECTED;
    await auditService.log(
      {
        actorId: access.userId,
        action,
        entityType: ENTITY,
        entityId: r.id,
        newValues: {
          name: r.name,
          talukaId: r.talukaId,
          villageId,
          requests: group.length,
          farmers: farmerIds.length,
          ...(note ? { note } : {}),
        },
        client,
      },
      tx,
    );
    return { resolved: group.length, farmersUpdated: villageId ? farmerIds.length : 0 };
  });
}

/** "Other" villages typed when a village was missing from the list (Admin Panel §4.3). */
export const otherVillagesService = {
  async list(q: ListOtherVillagesQuery) {
    const rows = await prisma.otherVillageRequest.findMany({
      where: {
        status: q.status,
        ...(q.talukaId ? { talukaId: q.talukaId } : {}),
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
      },
      include,
      orderBy: { createdAt: q.status === 'PENDING' ? 'asc' : 'desc' },
      take: 500,
    });
    return rows.map(toDto);
  },

  async create(access: AccessContext, input: CreateOtherVillageInput, client: ClientInfo) {
    const taluka = await prisma.location.findUnique({
      where: { id: input.talukaId },
      select: { level: true, isActive: true, deletedAt: true, name: true },
    });
    if (!taluka || taluka.deletedAt || taluka.level !== 'TALUKA') throw new BadRequestError('Choose the Taluka the village is in');
    if (!taluka.isActive) throw new BadRequestError(`Taluka ${taluka.name} is inactive`);
    const existing = await prisma.location.findFirst({
      where: { parentId: input.talukaId, deletedAt: null, name: { equals: input.name, mode: 'insensitive' } },
      select: { name: true },
    });
    if (existing) throw new ConflictError(`${existing.name} is already in the list for Taluka ${taluka.name}. Choose it instead.`);
    if (input.farmerId) {
      const f = await prisma.farmerProfile.findFirst({ where: { id: input.farmerId, deletedAt: null }, select: { id: true } });
      if (!f) throw new BadRequestError('Farmer not found');
    }
    const r = await prisma.$transaction(async (tx) => {
      const row = await tx.otherVillageRequest.create({
        data: {
          talukaId: input.talukaId,
          name: input.name,
          farmerId: input.farmerId ?? null,
          note: input.note ?? null,
          requestedById: access.userId,
        },
      });
      await auditService.log(
        {
          actorId: access.userId,
          action: OtherVillageAudit.REQUESTED,
          entityType: ENTITY,
          entityId: row.id,
          newValues: { talukaId: row.talukaId, name: row.name },
          client,
        },
        tx,
      );
      return row;
    });
    return toDto(await prisma.otherVillageRequest.findUniqueOrThrow({ where: { id: r.id }, include }));
  },

  /** The village existed after all: point the request (and waiting farmers) at it. */
  async map(access: AccessContext, id: string, villageId: string, client: ClientInfo) {
    const r = await findPending(id);
    const v = await prisma.location.findUnique({
      where: { id: villageId },
      select: { level: true, isActive: true, deletedAt: true, name: true },
    });
    if (!v || v.deletedAt || v.level !== 'VILLAGE') throw new BadRequestError('Choose an existing village');
    if (!v.isActive) throw new BadRequestError(`Village ${v.name} is inactive`);
    return resolveGroup(access, r, 'MAPPED', villageId, null, client);
  },

  /** Add the typed village to the Location Master under its Taluka (same rules as adding a location). */
  async add(access: AccessContext, id: string, input: AddOtherVillageInput, client: ClientInfo) {
    if (!access.can('locations:create')) throw new ForbiddenError('Missing permission: locations:create');
    const r = await findPending(id);
    const village = await locationsService.create(
      access,
      {
        parentId: r.talukaId,
        level: 'VILLAGE',
        name: input.name ?? r.name,
        code: input.code ?? null,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        isActive: true,
      },
      client,
    );
    return { villageId: village.id, ...(await resolveGroup(access, r, 'ADDED', village.id, null, client)) };
  },

  async reject(access: AccessContext, id: string, reason: string, client: ClientInfo) {
    const r = await findPending(id);
    return resolveGroup(access, r, 'REJECTED', null, reason, client);
  },
};
