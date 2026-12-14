import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { AppError, ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { people, personOf } from '../farmers/farmers.shared';
import { addDays, fullName, istStart } from '../field-work/field.shared';
import { afterCommitPushes } from '../notifications/notifications.engine';
import { selfAndAncestors, selfAndDescendants } from '../profiles/profiles.shared';
import { applyMappingChanges, type MappingChange } from './officer-distributor-map.shared';
import type { MappingHistoryQuery, MappingListQuery, SaveMappingInput } from './officer-distributor-map.validator';

/**
 * Officer–Distributor Mapping (Admin Panel §9.4, A07): one Officer per Distributor (`distributor.officerId`), with its
 * history. OWN scope = distributors the caller created. Lock order = Officer rows, then Distributor rows (id order),
 * as officer deactivation does.
 */
const STALE = 'Mappings changed while you were editing. Reload and try again.';
const officerRefSelect = { id: true, code: true, firstName: true, lastName: true, status: true } as const;
type OfficerRefRow = { id: string; code: string; firstName: string; lastName: string | null; status: string };
const officerRef = (o: OfficerRefRow | null) => (o ? { id: o.id, code: o.code, name: fullName(o), status: o.status } : null);

async function overlapping(locationId: string) {
  const [down, up] = await Promise.all([selfAndDescendants(locationId), selfAndAncestors(locationId)]);
  return [...new Set([...down, ...up])];
}

function areaLabel(names: string[]) {
  if (!names.length) return '';
  return names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', ');
}

/** The latest history row that gave each distributor its current officer. */
async function currentMappings(rows: { id: string; officerId: string | null }[]) {
  const mapped = rows.filter((r) => r.officerId);
  const out = new Map<string, { at: Date; byId: string | null }>();
  if (!mapped.length) return out;
  const hist = await prisma.officerDistributorMapHistory.findMany({
    where: { OR: mapped.map((r) => ({ distributorId: r.id, toOfficerId: r.officerId })) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { distributorId: true, createdAt: true, changedById: true },
  });
  for (const h of hist) if (!out.has(h.distributorId)) out.set(h.distributorId, { at: h.createdAt, byId: h.changedById });
  return out;
}

const rowSelect = {
  id: true,
  code: true,
  businessName: true,
  ownerName: true,
  mobile: true,
  accountStatus: true,
  officerId: true,
  tier: { select: { id: true, name: true } },
  officer: { select: officerRefSelect },
  areas: { select: { location: { select: { name: true } } }, orderBy: { location: { name: 'asc' as const } } },
} satisfies Prisma.DistributorProfileSelect;
type Row = Prisma.DistributorProfileGetPayload<{ select: typeof rowSelect }>;

async function toRows(rows: Row[]) {
  const maps = await currentMappings(rows);
  const users = await people([...maps.values()].map((m) => m.byId));
  return rows.map((d) => {
    const m = maps.get(d.id);
    return {
      distributor: {
        id: d.id,
        code: d.code,
        businessName: d.businessName,
        ownerName: d.ownerName,
        tier: d.tier,
        mobile: d.mobile,
        accountStatus: d.accountStatus,
        areaLabel: areaLabel(d.areas.map((a) => a.location.name)),
      },
      officer: d.officerId ? officerRef(d.officer) : null,
      mappedAt: d.officerId && m ? m.at : null,
      mappedBy: d.officerId && m ? personOf(users, m.byId) : null,
    };
  });
}

export const officerMappingService = {
  /**
   * ACTIVE officers (name order) with their mapped-distributor counts. With OWN scope the count covers only the
   * distributors the caller created (the same rows the caller sees in the list).
   */
  async officers(access: AccessContext) {
    const own = ownershipFilter(access, 'officer_distributor_map:list').createdById;
    const rows = await prisma.officerProfile.findMany({
      where: { deletedAt: null, status: 'ACTIVE' },
      select: {
        id: true,
        code: true,
        firstName: true,
        lastName: true,
        mobile: true,
        designation: { select: { id: true, name: true } },
        areas: { select: { location: { select: { id: true, name: true } } } },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
    });
    const counts = await prisma.distributorProfile.groupBy({
      by: ['officerId'],
      where: { deletedAt: null, officerId: { in: rows.map((r) => r.id) }, ...(own ? { createdById: own } : {}) },
      _count: { _all: true },
    });
    const countOf = new Map(counts.map((c) => [c.officerId, c._count._all]));
    return rows.map((o) => ({
      id: o.id,
      code: o.code,
      name: fullName(o),
      mobile: o.mobile,
      designation: o.designation,
      districts: o.areas.map((a) => a.location).sort((a, b) => a.name.localeCompare(b.name)),
      distributorCount: countOf.get(o.id) ?? 0,
    }));
  },

  async list(access: AccessContext, q: MappingListQuery) {
    const own = ownershipFilter(access, 'officer_distributor_map:list').createdById;
    const and: Prisma.DistributorProfileWhereInput[] = [{ deletedAt: null }];
    if (own) and.push({ createdById: own });
    if (q.accountStatus !== 'ALL') and.push({ accountStatus: q.accountStatus });
    if (q.officerId) and.push({ officerId: q.officerId });
    if (q.mapped === 'mapped') and.push({ officerId: { not: null } });
    if (q.mapped === 'unmapped') and.push({ officerId: null });
    if (q.tierId) and.push({ tierId: q.tierId });
    if (q.locationId) and.push({ areas: { some: { locationId: { in: await overlapping(q.locationId) } } } });
    if (q.search)
      and.push({
        OR: [
          { businessName: { contains: q.search, mode: 'insensitive' } },
          { ownerName: { contains: q.search, mode: 'insensitive' } },
          { code: { contains: q.search, mode: 'insensitive' } },
          { mobile: { contains: q.search } },
        ],
      });
    const where = { AND: and };
    const total = await prisma.distributorProfile.count({ where });
    if (q.sortBy !== 'mappedAt') {
      const rows = await prisma.distributorProfile.findMany({
        where,
        select: rowSelect,
        orderBy: q.sortBy === 'createdAt' ? [{ createdAt: q.sortOrder }, { id: 'desc' }] : [{ businessName: q.sortOrder }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      });
      return paginated(await toRows(rows), total, q.page, q.limit);
    }
    // mappedAt: the time of the history row that made the current mapping (unknown / unmapped last).
    const all = await prisma.distributorProfile.findMany({ where, select: { id: true, officerId: true, businessName: true } });
    const maps = await currentMappings(all);
    const dir = q.sortOrder === 'asc' ? 1 : -1;
    all.sort((a, b) => {
      const x = maps.get(a.id)?.at.getTime();
      const y = maps.get(b.id)?.at.getTime();
      if (x === undefined || y === undefined) return x === y ? a.businessName.localeCompare(b.businessName) : x === undefined ? 1 : -1;
      return (x - y) * dir || a.id.localeCompare(b.id);
    });
    const ids = all.slice((q.page - 1) * q.limit, q.page * q.limit).map((d) => d.id);
    const rows = await prisma.distributorProfile.findMany({ where: { id: { in: ids } }, select: rowSelect });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return paginated(await toRows(ids.map((id) => byId.get(id)!)), total, q.page, q.limit);
  },

  async history(access: AccessContext, q: MappingHistoryQuery) {
    const own = ownershipFilter(access, 'officer_distributor_map:list').createdById;
    const and: Prisma.OfficerDistributorMapHistoryWhereInput[] = [];
    if (own) and.push({ distributor: { createdById: own } });
    if (q.distributorId) and.push({ distributorId: q.distributorId });
    if (q.officerId) and.push({ OR: [{ fromOfficerId: q.officerId }, { toOfficerId: q.officerId }] });
    if (q.action) and.push({ action: q.action });
    if (q.source) and.push({ source: q.source });
    if (q.from) and.push({ createdAt: { gte: istStart(q.from) } });
    if (q.to) and.push({ createdAt: { lt: istStart(addDays(q.to, 1)) } });
    const where = { AND: and };
    const [rows, total] = await Promise.all([
      prisma.officerDistributorMapHistory.findMany({
        where,
        include: {
          distributor: { select: { id: true, code: true, businessName: true } },
          fromOfficer: { select: officerRefSelect },
          toOfficer: { select: officerRefSelect },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.officerDistributorMapHistory.count({ where }),
    ]);
    const users = await people(rows.map((r) => r.changedById));
    const items = rows.map((h) => ({
      id: h.id,
      distributor: h.distributor,
      action: h.action,
      fromOfficer: officerRef(h.fromOfficer),
      toOfficer: officerRef(h.toOfficer),
      source: h.source,
      by: personOf(users, h.changedById),
      reason: h.reason,
      at: h.createdAt,
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** Save Changes for one officer: assign / move / remove in one transaction. */
  async save(access: AccessContext, input: SaveMappingInput, client: ClientInfo) {
    const issues: ErrorDetail[] = [];
    const assignSet = new Set(input.assign);
    input.remove.forEach((id, i) => {
      if (assignSet.has(id))
        issues.push({ field: `body.remove.${i}`, message: 'This distributor is both assigned and removed. Choose one.' });
    });
    if (!input.assign.length && !input.remove.length)
      issues.push({ field: 'body.assign', message: 'Choose distributors to assign or remove.' });
    if (issues.length) throw new ValidationError(issues);
    const listed = [...new Set([...input.assign, ...input.remove])];
    const seen = new Map(
      (await prisma.distributorProfile.findMany({ where: { id: { in: listed } }, select: { id: true, officerId: true } })).map((d) => [
        d.id,
        d.officerId,
      ]),
    );
    return afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          const officerIds = [...new Set([input.officerId, ...[...seen.values()].filter((x): x is string => !!x)])];
          await tx.$queryRaw`SELECT id FROM sct_officer_profiles WHERE id = ANY(${officerIds}::uuid[]) ORDER BY id FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM sct_distributor_profiles WHERE id = ANY(${listed}::uuid[]) ORDER BY id FOR UPDATE`;
          const rows = await tx.distributorProfile.findMany({
            where: { id: { in: listed } },
            select: {
              id: true,
              code: true,
              businessName: true,
              officerId: true,
              accountStatus: true,
              deletedAt: true,
              createdById: true,
              officer: { select: { firstName: true, lastName: true } },
            },
          });
          const byId = new Map(rows.map((r) => [r.id, r]));
          if (rows.some((r) => (seen.get(r.id) ?? null) !== r.officerId)) throw new ConflictError(STALE);

          const target = await tx.officerProfile.findUnique({
            where: { id: input.officerId },
            select: { id: true, status: true, deletedAt: true, firstName: true, lastName: true },
          });
          const errors: ErrorDetail[] = [];
          if (!target || target.deletedAt || target.status !== 'ACTIVE')
            errors.push({ field: 'body.officerId', message: 'Choose an active officer.' });
          input.assign.forEach((id, i) => {
            const d = byId.get(id);
            if (!d || d.deletedAt) errors.push({ field: `body.assign.${i}`, message: 'Distributor not found.' });
            else if (d.accountStatus !== 'ACTIVE')
              errors.push({ field: `body.assign.${i}`, message: `${d.code} is not an active distributor.` });
          });
          input.remove.forEach((id, i) => {
            const d = byId.get(id);
            if (!d || d.deletedAt) errors.push({ field: `body.remove.${i}`, message: 'Distributor not found.' });
            else if (d.officerId !== input.officerId)
              errors.push({ field: `body.remove.${i}`, message: `${d.code} is not assigned to this officer.` });
          });
          if (errors.length) throw new ValidationError(errors);
          for (const d of rows) assertOwnership(access, 'officer_distributor_map:edit', d.createdById);

          const moves: ErrorDetail[] = [];
          const changes: MappingChange[] = [];
          let unchanged = 0;
          input.assign.forEach((id, i) => {
            const d = byId.get(id)!;
            if (d.officerId === input.officerId) return void unchanged++;
            if (d.officerId && !input.confirmMoves)
              moves.push({
                field: `assign.${i}`,
                message: `${d.businessName} is already assigned to ${d.officer ? fullName(d.officer) : 'another officer'}. Move to ${fullName(target!)}?`,
              });
            changes.push({ distributorId: id, fromOfficerId: d.officerId, toOfficerId: input.officerId });
          });
          if (moves.length)
            throw new AppError(409, 'MOVE_CONFIRMATION_REQUIRED', 'Some distributors are already assigned to another officer.', moves);
          for (const id of input.remove) changes.push({ distributorId: id, fromOfficerId: input.officerId, toOfficerId: null });

          const toAssign = changes.filter((c) => c.toOfficerId).map((c) => c.distributorId);
          const toRemove = changes.filter((c) => !c.toOfficerId).map((c) => c.distributorId);
          if (toAssign.length)
            await tx.distributorProfile.updateMany({
              where: { id: { in: toAssign } },
              data: { officerId: input.officerId, updatedById: access.userId },
            });
          if (toRemove.length)
            await tx.distributorProfile.updateMany({
              where: { id: { in: toRemove } },
              data: { officerId: null, updatedById: access.userId },
            });
          await applyMappingChanges(tx, changes, { source: 'MAPPING_SCREEN', actorId: access.userId, client });
          return {
            assigned: changes.filter((c) => c.toOfficerId && !c.fromOfficerId).length,
            moved: changes.filter((c) => c.toOfficerId && c.fromOfficerId).length,
            removed: toRemove.length,
            unchanged,
          };
        },
        { timeout: 60_000 },
      ),
    );
  },

  /** Removes one distributor's mapping (unmapped → 409). */
  async remove(access: AccessContext, distributorId: string, client: ClientInfo) {
    const d = await prisma.distributorProfile.findUnique({
      where: { id: distributorId },
      select: { officerId: true, createdById: true, deletedAt: true },
    });
    if (!d || d.deletedAt) throw new NotFoundError('Distributor');
    assertOwnership(access, 'officer_distributor_map:edit', d.createdById);
    if (!d.officerId) throw new ConflictError('This distributor is not assigned to an officer.');
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sct_officer_profiles WHERE id = ${d.officerId}::uuid FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM sct_distributor_profiles WHERE id = ${distributorId}::uuid FOR UPDATE`;
        const now = await tx.distributorProfile.findUniqueOrThrow({ where: { id: distributorId }, select: { officerId: true } });
        if (!now.officerId) throw new ConflictError('This distributor is not assigned to an officer.');
        if (now.officerId !== d.officerId) throw new ConflictError(STALE);
        await tx.distributorProfile.update({ where: { id: distributorId }, data: { officerId: null, updatedById: access.userId } });
        await applyMappingChanges(tx, [{ distributorId, fromOfficerId: now.officerId, toOfficerId: null }], {
          source: 'MAPPING_SCREEN',
          actorId: access.userId,
          client,
        });
      }),
    );
    return { distributorId, removed: true as const };
  },
};
