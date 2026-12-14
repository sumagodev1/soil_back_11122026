import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AppError, ConflictError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { csvRow } from '../../utils/csv';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { linkedUsers, selfAndAncestors, selfAndDescendants, todayIst } from '../profiles/profiles.shared';
import { assertDistributor, assertOfficer, dto, include, listWhere, toDto } from './farmers.service';
import {
  assignmentChanges,
  ENTITY,
  FarmerAudit,
  findLive,
  fullName,
  isNewAt,
  istDay,
  lockAssignees,
  lockFarmer,
  newSince,
  notifyNewFarmer,
  people,
  personOf,
  recordAssignments,
  villagePaths,
  type AssignmentChange,
} from './farmers.shared';
import type { BulkAssignInput, ExportFarmersQuery, ReassignInput, UnassignedQuery } from './farmers.validator';

/**
 * Farmer Management (Admin Panel §6.1–6.2, step 13): the Unassigned Farmers queue, reassignment (one farmer or
 * up to 100 at once) with immutable history, the coverage-filtered pickers and the CSV export.
 */
export const UNASSIGNED_REASONS = [
  'NO_OFFICER',
  'OFFICER_INACTIVE',
  'OFFICER_OUT_OF_AREA',
  'NO_DISTRIBUTOR',
  'DISTRIBUTOR_INACTIVE',
  'DISTRIBUTOR_OUT_OF_AREA',
] as const;
type Reason = (typeof UNASSIGNED_REASONS)[number];
const OFFICER_REASONS: Reason[] = ['NO_OFFICER', 'OFFICER_INACTIVE', 'OFFICER_OUT_OF_AREA'];
const DISTRIBUTOR_REASONS: Reason[] = ['NO_DISTRIBUTOR', 'DISTRIBUTOR_INACTIVE', 'DISTRIBUTOR_OUT_OF_AREA'];

const SORT_COLUMN: Record<UnassignedQuery['sortBy'], string> = { createdAt: 'created_at', code: 'code', firstName: 'first_name' };
export const MAX_EXPORT_ROWS = 10_000;

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

type ReasonRow = { id: string } & Record<'r1' | 'r2' | 'r3' | 'r4' | 'r5' | 'r6', boolean>;

/**
 * One row per live farmer matching the filters, with a flag per reason. A farmer is unassigned when it has no
 * Officer / Distributor, when it is inactive (deleted, not ACTIVE), or when it no longer covers the village
 * (Officer with Districts, none containing it; Distributor none of whose areas is the village or an ancestor).
 */
export function reasonsSql(where: Prisma.Sql) {
  return Prisma.sql`
    WITH RECURSIVE anc AS (
      SELECT v.id AS village_id, v.id AS loc_id, v.parent_id FROM sct_locations v
       WHERE v.id IN (SELECT DISTINCT village_id FROM sct_farmer_profiles WHERE deleted_at IS NULL)
      UNION ALL
      SELECT anc.village_id, l.id, l.parent_id FROM sct_locations l JOIN anc ON l.id = anc.parent_id
    ),
    flagged AS (
      SELECT f.id, f.created_at, f.code, f.first_name,
        (f.officer_id IS NULL) AS r1,
        (o.id IS NOT NULL AND (o.deleted_at IS NOT NULL OR o.status <> 'ACTIVE')) AS r2,
        (o.id IS NOT NULL
          AND EXISTS (SELECT 1 FROM sct_officer_areas oa WHERE oa.officer_id = o.id)
          AND NOT EXISTS (SELECT 1 FROM sct_officer_areas oa JOIN anc ON anc.loc_id = oa.location_id
                           WHERE oa.officer_id = o.id AND anc.village_id = f.village_id)) AS r3,
        (f.distributor_id IS NULL) AS r4,
        (d.id IS NOT NULL AND (d.deleted_at IS NOT NULL OR d.account_status <> 'ACTIVE')) AS r5,
        (d.id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM sct_distributor_areas da JOIN anc ON anc.loc_id = da.location_id
                           WHERE da.distributor_id = d.id AND anc.village_id = f.village_id)) AS r6
      FROM sct_farmer_profiles f
      LEFT JOIN sct_officer_profiles o ON o.id = f.officer_id
      LEFT JOIN sct_distributor_profiles d ON d.id = f.distributor_id
      WHERE ${where}
    )`;
}

const reasonsOf = (r: ReasonRow): Reason[] => UNASSIGNED_REASONS.filter((_, i) => r[`r${i + 1}` as keyof ReasonRow]);

/** Checks the new Officer / Distributor of each change against the farmer's village (with `db` inside a transaction). */
async function checkChanges(changes: AssignmentChange[], villageId: string, db: Prisma.TransactionClient = prisma) {
  for (const c of changes) {
    if (c.kind === 'OFFICER') await assertOfficer(c.toId, villageId, db);
    else await assertDistributor(c.toId, villageId, db);
  }
}

/** Loads the farmers and checks every one like a reassignment; collects the problems per farmer index. */
async function checkFarmers(access: AccessContext, input: BulkAssignInput) {
  const rows = await prisma.farmerProfile.findMany({ where: { id: { in: input.farmerIds } } });
  const details: ErrorDetail[] = [];
  const plan: { farmer: (typeof rows)[number]; changes: AssignmentChange[] }[] = [];
  for (const [i, id] of input.farmerIds.entries()) {
    const field = `body.farmerIds.${i}`;
    const f = rows.find((r) => r.id === id);
    if (!f || f.deletedAt) {
      details.push({ field, message: 'Farmer not found' });
      continue;
    }
    try {
      assertOwnership(access, 'farmers:edit', f.createdById);
      const changes = assignmentChanges(f, { officerId: input.officerId, distributorId: input.distributorId });
      await checkChanges(changes, f.villageId);
      plan.push({ farmer: f, changes });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      details.push({ field, message: `${f.code}: ${err.message}` });
    }
  }
  return { details, plan };
}

export const farmerManagementService = {
  /** Unassigned Farmers queue (Admin Panel §6.2). OWN scope of farmers:list = farmers you created. */
  async unassigned(access: AccessContext, q: UnassignedQuery) {
    const own = ownershipFilter(access, 'farmers:list');
    const conds: Prisma.Sql[] = [Prisma.sql`f.deleted_at IS NULL`];
    if (own.createdById) conds.push(Prisma.sql`f.created_by = ${own.createdById}::uuid`);
    if (q.source) conds.push(Prisma.sql`f.source::text = ${q.source}`);
    if (q.locationId) conds.push(Prisma.sql`f.village_id = ANY(${await selfAndDescendants(q.locationId)}::uuid[])`);
    if (q.search) {
      const s = `%${escapeLike(q.search)}%`;
      conds.push(Prisma.sql`(f.first_name ILIKE ${s} OR f.last_name ILIKE ${s} OR f.mobile ILIKE ${s} OR f.code ILIKE ${s})`);
    }
    const officerSide = Prisma.sql`(r1 OR r2 OR r3)`;
    const distributorSide = Prisma.sql`(r4 OR r5 OR r6)`;
    const missing =
      q.missing === 'officer'
        ? officerSide
        : q.missing === 'distributor'
          ? distributorSide
          : Prisma.sql`(${officerSide} OR ${distributorSide})`;
    const base = reasonsSql(Prisma.join(conds, ' AND '));
    const order = Prisma.raw(`${SORT_COLUMN[q.sortBy]} ${q.sortOrder === 'asc' ? 'ASC' : 'DESC'}, id DESC`);
    const [[count], page] = await Promise.all([
      prisma.$queryRaw<{ n: bigint }[]>`${base} SELECT COUNT(*) AS n FROM flagged WHERE ${missing}`,
      prisma.$queryRaw<ReasonRow[]>`${base} SELECT id::text AS id, r1, r2, r3, r4, r5, r6 FROM flagged WHERE ${missing}
        ORDER BY ${order} LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
    ]);
    const rows = await prisma.farmerProfile.findMany({
      where: { id: { in: page.map((r) => r.id) } },
      include: {
        officer: { select: { id: true, code: true, firstName: true, lastName: true, status: true } },
        distributor: { select: { id: true, code: true, businessName: true, accountStatus: true } },
      },
    });
    const [paths, since] = await Promise.all([villagePaths(rows.map((r) => r.villageId)), newSince()]);
    const items = page.map((p) => {
      const f = rows.find((r) => r.id === p.id)!;
      return {
        id: f.id,
        code: f.code,
        name: fullName(f),
        mobile: f.mobile,
        villageId: f.villageId,
        villagePath: paths.get(f.villageId) ?? '',
        source: f.source,
        status: f.status,
        isNew: isNewAt(f.createdAt, since),
        createdAt: f.createdAt,
        officer: f.officer ? { id: f.officer.id, code: f.officer.code, name: fullName(f.officer), status: f.officer.status } : null,
        distributor: f.distributor,
        reasons: reasonsOf(p),
      };
    });
    return paginated(items, Number(count?.n ?? 0), q.page, q.limit);
  },

  /** Officers and Distributors that may take this farmer's village (the reassign pickers). */
  async assignmentOptions(access: AccessContext, id: string) {
    const f = await findLive(id);
    assertOwnership(access, 'farmers:edit', f.createdById);
    const up = await selfAndAncestors(f.villageId);
    const [village, paths, officers, distributors] = await Promise.all([
      prisma.location.findUniqueOrThrow({ where: { id: f.villageId }, select: { id: true, name: true } }),
      villagePaths([f.villageId]),
      prisma.officerProfile.findMany({
        where: { deletedAt: null, status: 'ACTIVE', OR: [{ areas: { none: {} } }, { areas: { some: { locationId: { in: up } } } }] },
        select: {
          id: true,
          code: true,
          firstName: true,
          lastName: true,
          areas: { select: { location: { select: { name: true } } } },
        },
        orderBy: [{ firstName: 'asc' }, { code: 'asc' }],
        take: 200,
      }),
      prisma.distributorProfile.findMany({
        where: { deletedAt: null, accountStatus: 'ACTIVE', tier: { canAddFarmers: true }, areas: { some: { locationId: { in: up } } } },
        select: { id: true, code: true, businessName: true, tier: { select: { code: true, name: true } } },
        orderBy: [{ businessName: 'asc' }, { code: 'asc' }],
        take: 200,
      }),
    ]);
    return {
      village: { id: village.id, name: village.name, path: paths.get(village.id) ?? village.name },
      officers: officers.map((o) => ({
        id: o.id,
        code: o.code,
        name: fullName(o),
        districts: o.areas.map((a) => a.location.name).sort(),
        anyDistrict: o.areas.length === 0,
      })),
      distributors,
    };
  },

  /** Reassign one farmer's Officer and/or Distributor, with a reason (Admin Panel §6.1). */
  async reassign(access: AccessContext, id: string, input: ReassignInput, client: ClientInfo) {
    const f = await findLive(id);
    assertOwnership(access, 'farmers:edit', f.createdById);
    const changes = assignmentChanges(f, { officerId: input.officerId, distributorId: input.distributorId });
    if (!changes.length) throw new ConflictError('Already assigned: the farmer already has this Officer / Distributor');
    await checkChanges(changes, f.villageId);
    await prisma.$transaction(async (tx) => {
      // Lock order: Officer, Distributor, then the farmer (see farmers.shared). The targets are checked again
      // under their lock, so a concurrent deactivation / suspension is either seen here or waits for us.
      await lockAssignees(tx, { officerId: input.officerId, distributorId: input.distributorId });
      await lockFarmer(tx, id, f.updatedAt, input.expectedUpdatedAt);
      await checkChanges(changes, f.villageId, tx);
      await write(tx, access, f, changes, { source: 'REASSIGN', reason: input.reason, client });
    });
    return dto(id);
  },

  /**
   * Assign up to 100 farmers at once (Unassigned queue). All or nothing: every farmer is checked like a
   * reassignment and any problem refuses the whole request (422, details per body.farmerIds.<i>).
   */
  async bulkAssign(access: AccessContext, input: BulkAssignInput, client: ClientInfo) {
    const { details, plan } = await checkFarmers(access, input);
    if (details.length) throw new ValidationError(details, 'Some farmers cannot be assigned; nothing was changed');
    const batchId = randomUUID();
    // Id order: two overlapping bulk requests lock their common farmers in the same order (no deadlock).
    const todo = plan.filter((p) => p.changes.length).sort((a, b) => (a.farmer.id < b.farmer.id ? -1 : a.farmer.id > b.farmer.id ? 1 : 0));
    await prisma.$transaction(
      async (tx) => {
        // Lock everything first (Officer, Distributor, then every farmer), re-check under the locks, and only
        // then write and notify: a stale farmer or a target that just became inactive refuses the whole
        // request before anyone is notified.
        await lockAssignees(tx, { officerId: input.officerId, distributorId: input.distributorId });
        for (const p of todo) await lockFarmer(tx, p.farmer.id, p.farmer.updatedAt);
        const stale: ErrorDetail[] = [];
        for (const p of todo) {
          try {
            await checkChanges(p.changes, p.farmer.villageId, tx);
          } catch (err) {
            if (!(err instanceof AppError)) throw err;
            stale.push({ field: `body.farmerIds.${input.farmerIds.indexOf(p.farmer.id)}`, message: `${p.farmer.code}: ${err.message}` });
          }
        }
        if (stale.length) throw new ValidationError(stale, 'Some farmers cannot be assigned; nothing was changed');
        for (const p of todo)
          await write(tx, access, p.farmer, p.changes, { source: 'BULK_ASSIGN', reason: input.reason, batchId, client });
      },
      { timeout: 60_000 },
    );
    return { batchId, updated: todo.length, skipped: plan.length - todo.length };
  },

  /** Assignment history, newest first. */
  async assignments(access: AccessContext, id: string) {
    const f = await findLive(id);
    assertOwnership(access, 'farmers:view', f.createdById);
    const rows = await prisma.farmerAssignment.findMany({ where: { farmerId: id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const ids = (kind: AssignmentChange['kind']) =>
      rows
        .filter((r) => r.kind === kind)
        .flatMap((r) => [r.fromId, r.toId])
        .filter((x): x is string => !!x);
    const [officers, distributors, users] = await Promise.all([
      prisma.officerProfile.findMany({
        where: { id: { in: ids('OFFICER') } },
        select: { id: true, code: true, firstName: true, lastName: true },
      }),
      prisma.distributorProfile.findMany({
        where: { id: { in: ids('DISTRIBUTOR') } },
        select: { id: true, code: true, businessName: true },
      }),
      people(rows.map((r) => r.changedById)),
    ]);
    const party = (kind: AssignmentChange['kind'], pid: string | null) => {
      if (!pid) return null;
      if (kind === 'OFFICER') {
        const o = officers.find((x) => x.id === pid);
        return o ? { id: o.id, code: o.code, name: fullName(o) } : { id: pid, code: '', name: 'Unknown officer' };
      }
      const d = distributors.find((x) => x.id === pid);
      return d ? { id: d.id, code: d.code, name: d.businessName } : { id: pid, code: '', name: 'Unknown distributor' };
    };
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      from: party(r.kind, r.fromId),
      to: party(r.kind, r.toId),
      reason: r.reason,
      source: r.source,
      batchId: r.batchId,
      changedBy: personOf(users, r.changedById),
      createdAt: r.createdAt,
    }));
  },

  /** CSV of the farmers list with the same filters (≤ 10 000 rows). OWN scope of farmers:export applies. */
  async exportCsv(access: AccessContext, q: ExportFarmersQuery, res: Response, client: ClientInfo) {
    const where = await listWhere(access, q, 'farmers:export');
    const rows = await prisma.farmerProfile.findMany({
      where,
      include,
      orderBy: [{ [q.sortBy]: q.sortOrder }, { id: 'desc' }],
      take: MAX_EXPORT_ROWS,
    });
    const [users, paths, since] = await Promise.all([
      linkedUsers(rows.map((r) => r.userId)),
      villagePaths(rows.map((r) => r.villageId)),
      newSince(),
    ]);
    let out = '﻿' + csvRow(['Farmer ID', 'Name', 'Mobile', 'Village', 'Officer', 'Distributor', 'Source', 'Status', 'Registered', 'New']);
    for (const r of rows) {
      const d = toDto(r, users, paths, since);
      out += csvRow([
        d.code,
        d.name,
        d.mobile,
        d.villagePath,
        d.officer ? `${d.officer.code} ${d.officer.name}` : '',
        d.distributor ? `${d.distributor.code} ${d.distributor.businessName}` : '',
        d.source,
        d.status,
        istDay(d.createdAt),
        d.isNew ? 'Yes' : 'No',
      ]);
    }
    const { page: _page, limit: _limit, format: _format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: FarmerAudit.EXPORTED,
      entityType: ENTITY,
      newValues: { count: rows.length, filters },
      client,
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="farmers-${todayIst().replace(/-/g, '')}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(out);
  },
};

/** Applies Officer / Distributor changes to a locked farmer: the update, history rows, audit and notifications. */
async function write(
  tx: Prisma.TransactionClient,
  access: AccessContext,
  f: { id: string; code: string; firstName: string; lastName: string | null; villageId: string },
  changes: AssignmentChange[],
  meta: { source: 'REASSIGN' | 'BULK_ASSIGN'; reason: string; batchId?: string; client: ClientInfo },
) {
  const officer = changes.find((c) => c.kind === 'OFFICER');
  const distributor = changes.find((c) => c.kind === 'DISTRIBUTOR');
  await tx.farmerProfile.update({
    where: { id: f.id },
    data: {
      ...(officer ? { officerId: officer.toId } : {}),
      ...(distributor ? { distributorId: distributor.toId } : {}),
      updatedById: access.userId,
    },
  });
  await recordAssignments(
    tx,
    changes.map((c) => ({ ...c, farmerId: f.id })),
    { source: meta.source, reason: meta.reason, batchId: meta.batchId ?? null, changedById: access.userId },
  );
  await auditService.log(
    {
      actorId: access.userId,
      action: FarmerAudit.REASSIGNED,
      entityType: ENTITY,
      entityId: f.id,
      oldValues: {
        ...(officer ? { officerId: officer.fromId } : {}),
        ...(distributor ? { distributorId: distributor.fromId } : {}),
      },
      newValues: {
        ...(officer ? { officerId: officer.toId } : {}),
        ...(distributor ? { distributorId: distributor.toId } : {}),
        reason: meta.reason,
        source: meta.source,
        ...(meta.batchId ? { batchId: meta.batchId } : {}),
      },
      client: meta.client,
    },
    tx,
  );
  await notifyNewFarmer(tx, f, { officerId: officer?.toId, distributorId: distributor?.toId });
}
