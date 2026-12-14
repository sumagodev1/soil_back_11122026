import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import {
  assertAreas,
  assertMobileFree,
  assertTransition,
  assertUserLinkable,
  endSessions,
  linkableUsers,
  linkedUsers,
  nextCode,
  searchWhere,
  type StatusInput,
} from '../profiles/profiles.shared';
import { filesService, registerFileAccess } from '../files/files.service';
import type { CreateOfficerInput, ListOfficersQuery, UpdateOfficerInput } from './officers.validator';
import { lockOfficerFarmers, recordOfficerDeactivation } from '../farmers/farmers.shared';
import { cancelEnquiryVisitsOfOfficer } from '../field-work/assignment-hooks';
import { officerUsers } from '../field-work/field.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { applyMappingChanges } from '../officer-distributor-map/officer-distributor-map.shared';

const ENTITY = 'officer';

export const OfficerAudit = {
  CREATED: 'OFFICER_CREATED',
  UPDATED: 'OFFICER_UPDATED',
  STATUS_CHANGED: 'OFFICER_STATUS_CHANGED',
  DEACTIVATED: 'OFFICER_DEACTIVATED',
  USER_LINKED: 'OFFICER_USER_LINKED',
  DELETED: 'OFFICER_DELETED',
  RESTORED: 'OFFICER_RESTORED',
} as const;

const include = {
  designation: { select: { id: true, code: true, name: true } },
  areas: { select: { location: { select: { id: true, name: true, code: true, level: true } } } },
  _count: { select: { farmers: { where: { deletedAt: null } }, distributors: { where: { deletedAt: null } } } },
} satisfies Prisma.OfficerProfileInclude;
type Row = Prisma.OfficerProfileGetPayload<{ include: typeof include }>;

function toDto(o: Row, users: Awaited<ReturnType<typeof linkedUsers>>) {
  const { areas, _count, ...rest } = o;
  return {
    ...rest,
    name: [o.firstName, o.lastName].filter(Boolean).join(' '),
    districts: areas.map((a) => a.location),
    farmerCount: _count.farmers,
    distributorCount: _count.distributors,
    user: o.userId ? (users.get(o.userId) ?? null) : null,
  };
}

async function dto(id: string) {
  const o = await prisma.officerProfile.findUniqueOrThrow({ where: { id }, include });
  return toDto(o, await linkedUsers([o.userId]));
}

async function findLive(id: string) {
  const o = await prisma.officerProfile.findUnique({ where: { id } });
  if (!o || o.deletedAt) throw new NotFoundError('Officer');
  return o;
}

/**
 * Deactivation preview of a live officer (status checks, counts, District conflicts). `db` is the
 * deactivation transaction when called again under its locks.
 */
async function previewOf(db: Prisma.TransactionClient, id: string, replacementId: string) {
  const o = await db.officerProfile.findUnique({ where: { id } });
  if (!o || o.deletedAt) throw new NotFoundError('Officer');
  if (o.status === 'DEACTIVATED') throw new BadRequestError(`Officer ${o.code} is already deactivated`);
  if (replacementId === id) throw new BadRequestError('Choose another officer as the replacement');
  const r = await db.officerProfile.findUnique({ where: { id: replacementId }, include: { areas: true } });
  if (!r || r.deletedAt) throw new BadRequestError('Replacement officer not found');
  if (r.status !== 'ACTIVE') throw new BadRequestError(`Replacement ${r.code} is not active`);
  const [farmers, distributors, openTasks, openAssignedVisits] = await Promise.all([
    db.farmerProfile.findMany({ where: { officerId: id, deletedAt: null }, select: { id: true, villageId: true } }),
    db.distributorProfile.count({ where: { officerId: id, deletedAt: null } }),
    // Step 18a: open tasks of both sources move to the replacement.
    db.officerTask.count({ where: { officerId: id, status: { in: ['PENDING', 'IN_PROGRESS', 'OVERDUE'] } } }),
    // Step 18b: open assigned visits are cancelled (farmer targets when their farmers move, enquiry targets here).
    db.assignedVisit.count({ where: { officerId: id, status: { in: ['ASSIGNED', 'NOT_COMPLETED'] } } }),
  ]);
  const conflicts: { type: 'DISTRICT_NOT_COVERED'; locationId: string; name: string; farmers: number }[] = [];
  if (r.areas.length && farmers.length) {
    const districtOf = await db.$queryRaw<{ village_id: string; district_id: string; name: string }[]>`
      WITH RECURSIVE up AS (
        SELECT id AS village_id, id, parent_id, level FROM sct_locations WHERE id = ANY(${[...new Set(farmers.map((f) => f.villageId))]}::uuid[])
        UNION ALL
        SELECT up.village_id, l.id, l.parent_id, l.level FROM sct_locations l JOIN up ON l.id = up.parent_id
      )
      SELECT up.village_id, up.id AS district_id, l.name FROM up JOIN sct_locations l ON l.id = up.id WHERE up.level = 'DISTRICT'`;
    const covered = new Set(r.areas.map((a) => a.locationId));
    const byVillage = new Map(districtOf.map((x) => [x.village_id, x]));
    const missing = new Map<string, { name: string; farmers: number }>();
    for (const f of farmers) {
      const dist = byVillage.get(f.villageId);
      if (dist && !covered.has(dist.district_id)) {
        const m = missing.get(dist.district_id) ?? { name: dist.name, farmers: 0 };
        m.farmers++;
        missing.set(dist.district_id, m);
      }
    }
    for (const [locationId, m] of missing) conflicts.push({ type: 'DISTRICT_NOT_COVERED', locationId, ...m });
  }
  return {
    officer: { id: o.id, code: o.code, name: [o.firstName, o.lastName].filter(Boolean).join(' ') },
    replacement: { id: r.id, code: r.code, name: [r.firstName, r.lastName].filter(Boolean).join(' ') },
    counts: { farmers: farmers.length, distributors, openTasks, openAssignedVisits },
    conflicts,
  };
}

// Officer photos open for whoever may view officers.
registerFileAccess(ENTITY, async (access) => access.can('officers:view'));

/** Employee ID is unique among live officers (ignoring case). */
async function assertEmployeeIdFree(employeeId: string, selfId?: string) {
  const other = await prisma.officerProfile.findFirst({
    where: { deletedAt: null, employeeId: { equals: employeeId, mode: 'insensitive' }, ...(selfId ? { id: { not: selfId } } : {}) },
    select: { code: true },
  });
  if (other) throw new ConflictError(`Employee ID ${employeeId} already belongs to officer ${other.code}`);
}

/**
 * An officer's mobile must not belong to any Admin, Distributor or Farmer login (Admin Panel §9.1): besides
 * the profile checks, no other user may have it as phone.
 */
async function assertMobileNotALogin(mobile: string, ownUserId?: string | null) {
  const u = await prisma.user.findFirst({
    where: {
      deletedAt: null,
      phone: { in: [mobile, `+91${mobile}`, `91${mobile}`, `+91 ${mobile}`] },
      ...(ownUserId ? { id: { not: ownUserId } } : {}),
    },
    select: { username: true },
  });
  if (u) throw new ConflictError(`Mobile ${mobile} belongs to the login of user ${u.username}`);
}

async function assertDesignation(id: string | null | undefined) {
  if (!id) return;
  const d = await prisma.designation.findUnique({ where: { id }, select: { isActive: true, deletedAt: true, name: true } });
  if (!d || d.deletedAt) throw new BadRequestError('Designation not found');
  if (!d.isActive) throw new BadRequestError(`Designation ${d.name} is inactive`);
}

/** SCT Officer profiles. Protected by officers:*; OWN scope = officers this user created. */
export const officersService = {
  async list(access: AccessContext, q: ListOfficersQuery) {
    if (q.deleted && !access.can('officers:delete'))
      throw new ForbiddenError('Missing permission: officers:delete (required to list deleted officers)');
    const where: Prisma.OfficerProfileWhereInput = {
      deletedAt: q.deleted ? { not: null } : null,
      ...ownershipFilter(access, 'officers:list'),
      ...(q.status ? { status: q.status } : {}),
      ...(q.linked === undefined ? {} : { userId: q.linked ? { not: null } : null }),
      ...(q.designationId ? { designationId: q.designationId } : {}),
      ...(q.districtId ? { areas: { some: { locationId: q.districtId } } } : {}),
      ...(searchWhere(q.search, ['firstName', 'lastName', 'mobile', 'email']) as Prisma.OfficerProfileWhereInput),
    };
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await prisma.$transaction([
      prisma.officerProfile.findMany({ where, include, orderBy: [{ [q.sortBy]: q.sortOrder }, { id: 'desc' }], skip, take }),
      prisma.officerProfile.count({ where }),
    ]);
    const users = await linkedUsers(rows.map((r) => r.userId));
    return paginated(
      rows.map((r) => toDto(r, users)),
      total,
      q.page,
      q.limit,
    );
  },

  /** Active officers for pickers. */
  async options(_access: AccessContext, q: { search?: string }) {
    const rows = await prisma.officerProfile.findMany({
      where: {
        deletedAt: null,
        status: 'ACTIVE',
        ...(searchWhere(q.search, ['firstName', 'lastName', 'mobile']) as Prisma.OfficerProfileWhereInput),
      },
      select: { id: true, code: true, firstName: true, lastName: true, mobile: true, designation: { select: { code: true } } },
      orderBy: { firstName: 'asc' },
      take: 200,
    });
    return rows.map((o) => ({
      id: o.id,
      code: o.code,
      name: [o.firstName, o.lastName].filter(Boolean).join(' '),
      mobile: o.mobile,
      designation: o.designation?.code ?? null,
    }));
  },

  linkableUsers: (_access: AccessContext, search?: string) => linkableUsers('officer', search),

  async get(access: AccessContext, id: string) {
    const o = await findLive(id);
    assertOwnership(access, 'officers:view', o.createdById);
    return dto(id);
  },

  /** Only Super Admin creates officers (Admin Panel §1.4, §9.1). */
  async create(access: AccessContext, input: CreateOfficerInput, client: ClientInfo) {
    if (!access.isSuperAdmin) throw new ForbiddenError('Only Super Admin can create officers');
    await assertMobileFree('officer', input.mobile);
    await assertMobileNotALogin(input.mobile, input.userId);
    await assertEmployeeIdFree(input.employeeId);
    await assertDesignation(input.designationId);
    if (input.districtIds.length) await assertAreas(input.districtIds, 'DISTRICT', 'Officer');
    if (input.userId) await assertUserLinkable('officer', input.userId, input.mobile);
    const id = await prisma.$transaction(async (tx) => {
      const o = await tx.officerProfile.create({
        data: {
          code: await nextCode('officer', tx),
          firstName: input.firstName,
          lastName: input.lastName ?? null,
          mobile: input.mobile,
          email: input.email ?? null,
          employeeId: input.employeeId,
          photoKey: input.photoKey,
          dateOfBirth: new Date(input.dateOfBirth),
          address: input.address,
          designationId: input.designationId ?? null,
          userId: input.userId ?? null,
          createdById: access.userId,
          updatedById: access.userId,
          areas: { create: input.districtIds.map((locationId) => ({ locationId })) },
        },
      });
      await filesService.attach(access, [input.photoKey], ['OFFICER_PHOTO'], { type: ENTITY, id: o.id }, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: OfficerAudit.CREATED,
          entityType: ENTITY,
          entityId: o.id,
          newValues: { code: o.code, mobile: o.mobile },
          client,
        },
        tx,
      );
      return o.id;
    });
    return dto(id);
  },

  async update(access: AccessContext, id: string, input: UpdateOfficerInput, client: ClientInfo) {
    const o = await findLive(id);
    assertOwnership(access, 'officers:edit', o.createdById);
    const mobileChanged = !!input.mobile && input.mobile !== o.mobile;
    if (input.employeeId && input.employeeId !== o.employeeId) await assertEmployeeIdFree(input.employeeId, id);
    if (input.mobile && input.mobile !== o.mobile) {
      await assertMobileFree('officer', input.mobile, id);
      await assertMobileNotALogin(input.mobile, o.userId);
      // A linked user signs in with this mobile later (OTP); keep the link rules true.
      if (o.userId) await assertUserLinkable('officer', o.userId, input.mobile, id);
    }
    if (input.designationId && input.designationId !== o.designationId) await assertDesignation(input.designationId);
    if (input.districtIds?.length) await assertAreas(input.districtIds, 'DISTRICT', 'Officer');
    const { districtIds, dateOfBirth, ...rest } = input;
    const fields = { ...rest, ...(dateOfBirth ? { dateOfBirth: new Date(dateOfBirth) } : {}) };
    const change = diff(o as unknown as Record<string, unknown>, fields as Record<string, unknown>);
    const before = districtIds ? (await prisma.officerArea.findMany({ where: { officerId: id } })).map((a) => a.locationId).sort() : [];
    const areasChanged = !!districtIds && before.join() !== [...districtIds].sort().join();
    if (!change.changed && !areasChanged) return dto(id);
    await prisma.$transaction(async (tx) => {
      await tx.officerProfile.update({ where: { id }, data: { ...fields, updatedById: access.userId } });
      if (input.photoKey && input.photoKey !== o.photoKey)
        await filesService.attach(access, [input.photoKey], ['OFFICER_PHOTO'], { type: ENTITY, id }, tx);
      if (mobileChanged) await endSessions(o.userId, tx, 'MOBILE_CHANGED');
      if (areasChanged) {
        await tx.officerArea.deleteMany({ where: { officerId: id } });
        await tx.officerArea.createMany({ data: districtIds!.map((locationId) => ({ officerId: id, locationId })) });
      }
      await auditService.log(
        {
          actorId: access.userId,
          action: OfficerAudit.UPDATED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { ...change.oldValues, ...(areasChanged ? { districtIds: before } : {}) },
          newValues: { ...change.newValues, ...(areasChanged ? { districtIds } : {}) },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  async setStatus(access: AccessContext, id: string, input: StatusInput, client: ClientInfo) {
    const o = await findLive(id);
    assertOwnership(access, 'officers:edit', o.createdById);
    const t = assertTransition(access, 'officer', o.status, input);
    const data = {
      ...(t ? { status: t.to, statusReason: input.reason ?? null } : {}),
      ...(input.loginEnabled !== undefined ? { loginEnabled: input.loginEnabled } : {}),
    };
    const change = diff(o as unknown as Record<string, unknown>, data);
    if (!change.changed) return dto(id);
    await prisma.$transaction(async (tx) => {
      await tx.officerProfile.update({ where: { id }, data: { ...data, updatedById: access.userId } });
      // Suspending or turning login off ends all sessions at once.
      if (data.status === 'SUSPENDED' || data.loginEnabled === false) await endSessions(o.userId, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: OfficerAudit.STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: change.oldValues,
          newValues: change.newValues,
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  /**
   * Deactivate Officer & Reassignment (A05), step 1: what would move to the replacement, and what blocks it.
   * Farmers whose village is outside the replacement's Districts are conflicts: add those Districts first.
   * (A Distributor belongs to one officer only, so distributor mappings never conflict.)
   */
  async deactivatePreview(access: AccessContext, id: string, replacementId: string) {
    const o = await findLive(id);
    assertOwnership(access, 'officers:edit', o.createdById);
    return previewOf(prisma, id, replacementId);
  },

  /**
   * Step 2: in one transaction move farmers, distributor mappings (recorded in the mapping history) and open tasks
   * (step 18a; completed / cancelled tasks stay with this officer), then deactivate. The replacement is notified.
   */
  async deactivate(access: AccessContext, id: string, input: { replacementOfficerId: string; reason: string }, client: ClientInfo) {
    await officersService.deactivatePreview(access, id, input.replacementOfficerId);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        // Lock order as in farmer assignment (farmers.shared): Officer rows (both, id order), the officer's
        // Distributors, then its farmers. A farmer assignment to this officer either committed before (and its
        // farmer is moved here) or waits and then sees the officer DEACTIVATED.
        await tx.$queryRaw`SELECT id FROM sct_officer_profiles WHERE id IN (${id}::uuid, ${input.replacementOfficerId}::uuid) ORDER BY id FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM sct_distributor_profiles WHERE officer_id = ${id}::uuid AND deleted_at IS NULL ORDER BY id FOR UPDATE`;
        const farmerIds = await lockOfficerFarmers(tx, id);
        // Then the officer's open tasks (step 18a).
        const taskIds = (
          await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM sct_officer_tasks
           WHERE officer_id = ${id}::uuid AND status IN ('PENDING', 'IN_PROGRESS', 'OVERDUE') ORDER BY id FOR UPDATE`
        ).map((t) => t.id);
        // Checked again under the locks: not already deactivated, replacement still active, no new conflicts.
        const preview = await previewOf(tx, id, input.replacementOfficerId);
        if (preview.conflicts.length)
          throw new ConflictError(
            `Resolve first: ${preview.conflicts.map((c) => `${c.name} (${c.farmers} farmer(s))`).join(', ')} not covered by ${preview.replacement.code}`,
          );
        const o = await tx.officerProfile.findUniqueOrThrow({ where: { id } });
        // Exactly the locked farmers move, and each one's assignment history records the move (one batch).
        await recordOfficerDeactivation(tx, farmerIds, id, input.replacementOfficerId, input.reason, access.userId);
        const farmers = await tx.farmerProfile.updateMany({
          where: { id: { in: farmerIds } },
          data: { officerId: input.replacementOfficerId, updatedById: access.userId },
        });
        // Exactly the moved distributors get a mapping history row.
        const movedDistributors = await tx.$queryRaw<{ id: string }[]>`
        UPDATE sct_distributor_profiles SET officer_id = ${input.replacementOfficerId}::uuid, updated_by = ${access.userId}::uuid, updated_at = now()
         WHERE officer_id = ${id}::uuid AND deleted_at IS NULL
        RETURNING id::text AS id`;
        const distributors = { count: movedDistributors.length };
        const tasks = taskIds.length
          ? await tx.officerTask.findMany({ where: { id: { in: taskIds } }, select: { id: true, status: true } })
          : [];
        if (tasks.length) {
          const now = new Date();
          await tx.officerTask.updateMany({ where: { id: { in: taskIds } }, data: { officerId: input.replacementOfficerId } });
          await tx.officerTaskEvent.createMany({
            data: tasks.map((t) => ({
              taskId: t.id,
              event: 'REASSIGNED',
              status: t.status,
              actorKind: 'ADMIN' as const,
              actorId: access.userId,
              note: `Moved from ${o.code} (officer deactivated)`,
              at: now,
            })),
          });
        }
        // Step 18b: open assigned visits to this officer's enquiries (enquiries stay with the officer as history).
        await cancelEnquiryVisitsOfOfficer(tx, id);
        await tx.officerProfile.update({
          where: { id },
          data: { status: 'DEACTIVATED', statusReason: input.reason, loginEnabled: false, updatedById: access.userId },
        });
        const ended = await endSessions(o.userId, tx);
        await tx.officerReassignment.create({
          data: {
            officerId: id,
            replacementId: input.replacementOfficerId,
            farmers: farmers.count,
            distributors: distributors.count,
            openTasks: tasks.length,
            reason: input.reason,
            changedById: access.userId,
          },
        });
        // Mapping history + "Distributor assigned" for the replacement (this officer is deactivated: not notified).
        await applyMappingChanges(
          tx,
          movedDistributors.map((d) => ({ distributorId: d.id, fromOfficerId: id, toOfficerId: input.replacementOfficerId })),
          { source: 'OFFICER_DEACTIVATION', actorId: access.userId, reason: input.reason, client },
        );
        if (tasks.length) {
          const users = await officerUsers(tx, [input.replacementOfficerId]);
          const userId = users.get(input.replacementOfficerId);
          if (userId)
            await notify(
              {
                template: 'OFFICER_TASKS_REASSIGNED',
                userIds: [userId],
                vars: { count: String(tasks.length), officerName: [o.firstName, o.lastName].filter(Boolean).join(' ') },
                deepLink: null,
              },
              tx,
            );
        }
        await auditService.log(
          {
            actorId: access.userId,
            action: OfficerAudit.DEACTIVATED,
            entityType: ENTITY,
            entityId: id,
            oldValues: { status: o.status },
            newValues: {
              status: 'DEACTIVATED',
              reason: input.reason,
              replacementOfficerId: input.replacementOfficerId,
              farmers: farmers.count,
              distributors: distributors.count,
              openTasks: tasks.length,
              sessionsEnded: ended,
            },
            client,
          },
          tx,
        );
      }),
    );
    return dto(id);
  },

  /**
   * Profile & Activity (A04): mappings, counts, reassignments and the officer's audit trail. Tasks, daily
   * reports, visits, enquiries and weekly reports join here as their steps are built.
   */
  async activity(access: AccessContext, id: string) {
    const o = await findLive(id);
    assertOwnership(access, 'officers:view', o.createdById);
    const [distributors, farmers, farmerTotal, reassignments, audit, unread] = await Promise.all([
      prisma.distributorProfile.findMany({
        where: { officerId: id, deletedAt: null },
        select: { id: true, code: true, businessName: true, accountStatus: true, tier: { select: { name: true } } },
        orderBy: { businessName: 'asc' },
        take: 200,
      }),
      prisma.farmerProfile.findMany({
        where: { officerId: id, deletedAt: null },
        select: { id: true, code: true, firstName: true, lastName: true, village: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      prisma.farmerProfile.count({ where: { officerId: id, deletedAt: null } }),
      prisma.officerReassignment.findMany({
        where: { OR: [{ officerId: id }, { replacementId: id }] },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.auditLog.findMany({
        where: { entityType: ENTITY, entityId: id },
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: { id: true, action: true, createdAt: true, actorId: true, newValues: true },
      }),
      o.userId ? prisma.notification.count({ where: { userId: o.userId, readAt: null } }) : Promise.resolve(0),
    ]);
    const others = await prisma.officerProfile.findMany({
      where: { id: { in: reassignments.flatMap((r) => [r.officerId, r.replacementId]) } },
      select: { id: true, code: true, firstName: true, lastName: true },
    });
    const name = (x: { firstName: string; lastName: string | null }) => [x.firstName, x.lastName].filter(Boolean).join(' ');
    const byId = new Map(others.map((x) => [x.id, { id: x.id, code: x.code, name: name(x) }]));
    const actors = await prisma.user.findMany({
      where: { id: { in: audit.map((a) => a.actorId).filter((x): x is string => !!x) } },
      select: { id: true, firstName: true, lastName: true },
    });
    const actorName = new Map(actors.map((a) => [a.id, name(a)]));
    return {
      profile: await dto(id),
      distributors,
      farmers: { total: farmerTotal, recent: farmers.map((f) => ({ id: f.id, code: f.code, name: name(f), village: f.village.name })) },
      reassignments: reassignments.map((r) => ({
        id: r.id,
        direction: r.officerId === id ? 'OUT' : 'IN',
        officer: byId.get(r.officerId) ?? null,
        replacement: byId.get(r.replacementId) ?? null,
        farmers: r.farmers,
        distributors: r.distributors,
        openTasks: r.openTasks,
        reason: r.reason,
        createdAt: r.createdAt,
      })),
      history: audit.map((a) => ({
        id: a.id,
        action: a.action,
        createdAt: a.createdAt,
        by: a.actorId ? (actorName.get(a.actorId) ?? null) : null,
      })),
      unreadNotifications: unread,
    };
  },

  async linkUser(access: AccessContext, id: string, userId: string | null, client: ClientInfo) {
    const o = await findLive(id);
    assertOwnership(access, 'officers:edit', o.createdById);
    if (userId === o.userId) return dto(id);
    if (userId) await assertUserLinkable('officer', userId, o.mobile, id);
    await prisma.$transaction(async (tx) => {
      await tx.officerProfile.update({ where: { id }, data: { userId, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: OfficerAudit.USER_LINKED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { userId: o.userId },
          newValues: { userId },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  /** Soft delete. Farmers and Distributors mapped to the officer must be moved to another officer first. */
  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const o = await findLive(id);
    assertOwnership(access, 'officers:delete', o.createdById);
    const [farmers, distributors] = await Promise.all([
      prisma.farmerProfile.count({ where: { officerId: id, deletedAt: null } }),
      prisma.distributorProfile.count({ where: { officerId: id, deletedAt: null } }),
    ]);
    if (farmers || distributors) {
      throw new ConflictError(
        `Officer ${o.code} still has ${farmers} farmer(s) and ${distributors} distributor(s). Move them to another officer first.`,
      );
    }
    await prisma.$transaction(async (tx) => {
      await tx.officerProfile.update({ where: { id }, data: { deletedAt: new Date(), updatedById: access.userId } });
      await auditService.log(
        { actorId: access.userId, action: OfficerAudit.DELETED, entityType: ENTITY, entityId: id, oldValues: { code: o.code }, client },
        tx,
      );
    });
  },

  /** Restores a deleted officer as SUSPENDED. Its mobile and linked user must still be free. */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const o = await prisma.officerProfile.findUnique({ where: { id } });
    if (!o) throw new NotFoundError('Officer');
    if (!o.deletedAt) throw new BadRequestError('Officer is not deleted');
    assertOwnership(access, 'officers:delete', o.createdById);
    await assertMobileFree('officer', o.mobile, id);
    let userId = o.userId;
    if (userId) {
      try {
        await assertUserLinkable('officer', userId, o.mobile, id);
      } catch {
        userId = null; // the user moved on: restore unlinked
      }
    }
    await prisma.$transaction(async (tx) => {
      await tx.officerProfile.update({ where: { id }, data: { deletedAt: null, status: 'SUSPENDED', userId, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: OfficerAudit.RESTORED,
          entityType: ENTITY,
          entityId: id,
          newValues: { code: o.code, status: 'SUSPENDED', userId },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },
};
