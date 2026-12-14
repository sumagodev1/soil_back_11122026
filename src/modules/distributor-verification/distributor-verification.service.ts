import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { notify } from '../notifications/notifications.engine';
import { searchWhere } from '../profiles/profiles.shared';
import type {
  ApproveInput,
  ChangeDecisionInput,
  ChangeRejectInput,
  ChangeRequestsQuery,
  RejectInput,
  VerificationQueueQuery,
} from './distributor-verification.validator';
import {
  assertFresh,
  assertVillage,
  audit,
  changeRequestDto,
  changeRequestDtos,
  changeRequestInclude,
  CR_ENTITY,
  ENTITY,
  fieldLabels,
  fullProfile,
  loadDistributor,
  lockDistributor,
  missingFields,
  pick,
  ProfileAudit,
  profileValues,
  saveProfile,
  toColumns,
  type AdminCorrectionInput,
} from './profile.shared';

/**
 * Admin side of the Distributor business profile (Admin Panel §8.3, §11.5; step 12): the Profile Verification
 * queue, approve / reject (distributors:approve / distributors:reject, remarks required to reject), change
 * requests of approved profiles, and the direct correction of any field. Every decision locks the distributor
 * row and accepts `expectedUpdatedAt` (409 when the record changed since the admin opened it).
 */
const queueInclude = {
  tier: { select: { id: true, code: true, name: true } },
  parent: { select: { id: true, code: true, businessName: true } },
  village: { select: { id: true, name: true } },
  changeRequests: { where: { status: 'PENDING' }, select: { id: true }, take: 1 },
} satisfies Prisma.DistributorProfileInclude;
type QueueRow = Prisma.DistributorProfileGetPayload<{ include: typeof queueInclude }>;

const queueItem = (d: QueueRow) => ({
  id: d.id,
  code: d.code,
  businessName: d.businessName,
  ownerName: d.ownerName,
  mobile: d.mobile,
  tier: d.tier,
  parent: d.parent,
  verificationStatus: d.verificationStatus,
  verificationRemarks: d.verificationRemarks,
  submittedAt: d.submittedAt,
  approvedAt: d.approvedAt,
  accountStatus: d.accountStatus,
  village: d.village,
  hasPendingChangeRequest: d.changeRequests.length > 0,
});

const PROFILE_CHANGED = "The distributor's profile changed since you opened this request. Reload it and check the current values.";

async function findRequest(id: string) {
  const r = await prisma.profileChangeRequest.findUnique({ where: { id }, include: { distributor: { select: { createdById: true } } } });
  if (!r) throw new NotFoundError('Change request');
  return r;
}

export const verificationService = {
  /** The queue: profiles of one verification status (Pending Verification by default), oldest submission first. */
  async queue(access: AccessContext, q: VerificationQueueQuery) {
    const where: Prisma.DistributorProfileWhereInput = {
      deletedAt: null,
      verificationStatus: q.status,
      ...ownershipFilter(access, 'distributors:list'),
      ...(q.tierId ? { tierId: q.tierId } : {}),
      ...(searchWhere(q.search, ['businessName', 'ownerName', 'mobile']) as Prisma.DistributorProfileWhereInput),
    };
    const orderBy: Prisma.DistributorProfileOrderByWithRelationInput[] =
      q.sortBy === 'submittedAt'
        ? [{ submittedAt: { sort: q.sortOrder, nulls: 'last' } }, { id: 'desc' }]
        : [{ [q.sortBy]: q.sortOrder }, { id: 'desc' }];
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await prisma.$transaction([
      prisma.distributorProfile.findMany({ where, include: queueInclude, orderBy, skip, take }),
      prisma.distributorProfile.count({ where }),
    ]);
    return paginated(rows.map(queueItem), total, q.page, q.limit);
  },

  async get(access: AccessContext, id: string) {
    const d = await loadDistributor(id);
    assertOwnership(access, 'distributors:view', d.createdById);
    return fullProfile(id);
  },

  /** Approve (distributors:approve) or reject with remarks (distributors:reject) a profile pending verification. */
  async decide(access: AccessContext, id: string, input: (ApproveInput & { remarks?: undefined }) | RejectInput, client: ClientInfo) {
    const approve = input.remarks === undefined;
    const permission = approve ? 'distributors:approve' : 'distributors:reject';
    const d = await loadDistributor(id);
    assertOwnership(access, permission, d.createdById);
    assertFresh(d.updatedAt, input.expectedUpdatedAt);
    if (d.verificationStatus !== 'PENDING_VERIFICATION')
      throw new BadRequestError(`Only a profile pending verification can be ${approve ? 'approved' : 'rejected'}`);
    if (approve) {
      const missing = missingFields(d, d.fieldOfficers.length);
      if (missing.length) throw new BadRequestError(`The profile is incomplete: ${fieldLabels(missing)}`);
    }
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await lockDistributor(tx, id, d.updatedAt);
      await tx.distributorProfile.update({
        where: { id },
        data: approve
          ? {
              verificationStatus: 'APPROVED',
              verificationRemarks: null,
              approvedAt: now,
              approvedById: access.userId,
              updatedById: access.userId,
            }
          : { verificationStatus: 'REJECTED', verificationRemarks: input.remarks!, updatedById: access.userId },
      });
      await tx.distributorVerification.create({
        data: { distributorId: id, action: approve ? 'APPROVED' : 'REJECTED', remarks: input.remarks ?? null, actorId: access.userId },
      });
      await audit(
        access,
        approve ? ProfileAudit.APPROVED : ProfileAudit.REJECTED,
        { type: ENTITY, id },
        {
          oldValues: { verificationStatus: d.verificationStatus, verificationRemarks: d.verificationRemarks },
          newValues: { verificationStatus: approve ? 'APPROVED' : 'REJECTED', remarks: input.remarks ?? null },
        },
        client,
        tx,
      );
      // Last: notify() sends the push at once, so nothing may fail after it inside the transaction.
      if (d.userId)
        await notify(
          {
            template: approve ? 'DISTRIBUTOR_APPROVED' : 'DISTRIBUTOR_REJECTED',
            userIds: [d.userId],
            vars: { name: d.ownerName, code: d.code, reason: input.remarks ?? '' },
            deepLink: { screen: 'PROFILE_STATUS' },
          },
          tx,
        );
    });
    return fullProfile(id);
  },

  /** Admin direct correction of any field, sensitive ones included; the verification status does not change. */
  async correct(access: AccessContext, id: string, input: AdminCorrectionInput, client: ClientInfo) {
    const d = await loadDistributor(id);
    assertOwnership(access, 'distributors:edit', d.createdById);
    const { expectedUpdatedAt, ...fields } = input;
    assertFresh(d.updatedAt, expectedUpdatedAt);
    // A submitted or approved profile must stay complete; a draft may be corrected partially.
    const complete = d.verificationStatus === 'APPROVED' || d.verificationStatus === 'PENDING_VERIFICATION';
    await saveProfile(access, d, fields, { action: ProfileAudit.CORRECTED, complete, client });
    return fullProfile(id);
  },

  async changeRequests(access: AccessContext, q: ChangeRequestsQuery) {
    const where: Prisma.ProfileChangeRequestWhereInput = {
      status: q.status,
      ...(q.distributorId ? { distributorId: q.distributorId } : {}),
      distributor: {
        deletedAt: null,
        ...ownershipFilter(access, 'distributors:list'),
        ...(searchWhere(q.search, ['businessName', 'ownerName', 'mobile']) as Prisma.DistributorProfileWhereInput),
      },
    };
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await prisma.$transaction([
      prisma.profileChangeRequest.findMany({
        where,
        include: changeRequestInclude,
        orderBy: [{ createdAt: q.sortOrder }, { id: 'desc' }],
        skip,
        take,
      }),
      prisma.profileChangeRequest.count({ where }),
    ]);
    return paginated(await changeRequestDtos(rows), total, q.page, q.limit);
  },

  async changeRequest(access: AccessContext, id: string) {
    const r = await findRequest(id);
    assertOwnership(access, 'distributors:view', r.distributor.createdById);
    return changeRequestDto(id);
  },

  /**
   * Approve (distributors:approve: the requested values replace the profile's) or reject with remarks
   * (distributors:reject) a pending change request. The old values stay in use until approval.
   * `expectedUpdatedAt` (the request's) and `expectedProfileUpdatedAt` (the distributor's, as `profileUpdatedAt`
   * of the DTO): 409 when either changed since the admin opened the request.
   */
  async decideChange(
    access: AccessContext,
    id: string,
    input: (ChangeDecisionInput & { remarks?: undefined }) | ChangeRejectInput,
    client: ClientInfo,
  ) {
    const approve = input.remarks === undefined;
    const permission = approve ? 'distributors:approve' : 'distributors:reject';
    const r = await findRequest(id);
    assertOwnership(access, permission, r.distributor.createdById);
    assertFresh(r.updatedAt, input.expectedUpdatedAt, 'This change request');
    if (r.status !== 'PENDING') throw new BadRequestError(`Only a pending change request can be ${approve ? 'approved' : 'rejected'}`);
    const d = await loadDistributor(r.distributorId);
    const changes = r.changes as Record<string, unknown>;
    const fields = Object.keys(changes);
    if (approve) await assertVillage(changes.villageId as string | undefined, 'changes.villageId');
    const current = pick(profileValues(d), fields);
    const status = approve ? 'APPROVED' : 'REJECTED';
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_profile_change_requests WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.profileChangeRequest.findUniqueOrThrow({ where: { id } });
      if (locked.updatedAt.getTime() !== r.updatedAt.getTime())
        throw new ConflictError('This change request changed while the action ran. Reload it and try again.');
      // The profile row is locked when the changes are applied, or when the admin sent the profile updatedAt
      // they saw (409 when the profile changed since, e.g. an admin correction of the same fields).
      if (approve || input.expectedProfileUpdatedAt)
        await lockDistributor(tx, d.id, d.updatedAt, { at: input.expectedProfileUpdatedAt, message: PROFILE_CHANGED });
      if (approve) await tx.distributorProfile.update({ where: { id: d.id }, data: { ...toColumns(changes), updatedById: access.userId } });
      await tx.profileChangeRequest.update({
        where: { id },
        data: { status, remarks: input.remarks ?? null, decidedById: access.userId, decidedAt: new Date() },
      });
      await audit(
        access,
        approve ? ProfileAudit.CHANGE_APPROVED : ProfileAudit.CHANGE_REJECTED,
        { type: CR_ENTITY, id },
        {
          oldValues: { status: 'PENDING', ...(approve ? current : {}) },
          newValues: { status, distributorId: d.id, ...(approve ? changes : { remarks: input.remarks }) },
        },
        client,
        tx,
      );
      // Last: notify() sends the push at once, so nothing may fail after it inside the transaction.
      if (d.userId)
        await notify(
          {
            template: approve ? 'DISTRIBUTOR_CHANGE_APPROVED' : 'DISTRIBUTOR_CHANGE_REJECTED',
            userIds: [d.userId],
            vars: { name: d.ownerName, fields: fieldLabels(fields), reason: input.remarks ?? '' },
            deepLink: { screen: 'PROFILE_STATUS' },
          },
          tx,
        );
    });
    return changeRequestDto(id);
  },
};
