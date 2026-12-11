import type { VerificationStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { AppError, BadRequestError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import {
  assertVillage,
  attachChangeFiles,
  audit,
  changedFields,
  changeRequestDto,
  changeRequestDtos,
  changeRequestInclude,
  CR_ENTITY,
  ENTITY,
  FIELD_LABELS,
  fullProfile,
  loadDistributor,
  lockDistributor,
  missingFields,
  pick,
  ProfileAudit,
  profileValues,
  saveProfile,
  type BusinessProfileInput,
} from '../distributor-verification/profile.shared';
import { PROFILE_ROLE } from '../profiles/profiles.shared';
import type { CreateChangeRequestInput, DirectEditInput, OwnChangeRequestsQuery } from './distributor-app.validator';

/**
 * The Distributor app's own business profile (Development Plan D1.1–D1.7; Admin Panel §8.3): draft → submit →
 * verification; after approval, non-sensitive fields are edited directly and sensitive ones through a change
 * request. Role-based: the caller's user must hold DISTRIBUTOR and be linked to a live distributor profile.
 */
const UNDER_VERIFICATION = 'Your profile is under verification';

/**
 * 403 PROFILE_NOT_APPROVED (Development Plan: every Distributor API except profile draft / submit / check-mobile,
 * auth and common answers this until the profile is approved); `details[0].message` = the current status, so
 * the app can route to the Business Profile, Under Verification or Rejected screen.
 */
export function assertApproved(status: VerificationStatus) {
  if (status !== 'APPROVED')
    throw new AppError(403, 'PROFILE_NOT_APPROVED', 'Your profile is not approved yet.', [{ field: 'profileStatus', message: status }]);
}

export const distributorAppService = {
  /** The caller's own distributor id: a live profile linked to the user, account usable, login on (403 otherwise). */
  async resolve(access: AccessContext): Promise<{ id: string; verificationStatus: VerificationStatus }> {
    if (!access.roles.some((r) => r.code === PROFILE_ROLE.distributor)) throw new ForbiddenError('This API is for distributors only');
    const d = await prisma.distributorProfile.findFirst({
      where: { userId: access.userId, deletedAt: null },
      select: { id: true, accountStatus: true, loginEnabled: true, verificationStatus: true },
    });
    if (!d) throw new ForbiddenError('No distributor profile is linked to your account');
    if (d.accountStatus === 'SUSPENDED' || d.accountStatus === 'DEACTIVATED')
      throw new ForbiddenError(`Your distributor account is ${d.accountStatus.toLowerCase()}`);
    if (!d.loginEnabled) throw new ForbiddenError('Login is turned off for your distributor account');
    return { id: d.id, verificationStatus: d.verificationStatus };
  },

  profile: (id: string) => fullProfile(id),

  /** D1.2: partial data allowed; the profile becomes (or stays) a Draft. Refused while pending or once approved. */
  async saveDraft(access: AccessContext, id: string, input: BusinessProfileInput, client: ClientInfo) {
    const d = await loadDistributor(id);
    if (d.verificationStatus === 'PENDING_VERIFICATION') throw new ConflictError(UNDER_VERIFICATION);
    if (d.verificationStatus === 'APPROVED')
      throw new ConflictError('Your profile is approved: edit it directly, or request a change for firm, license, GST and address details');
    await saveProfile(access, d, input, { action: ProfileAudit.DRAFT_SAVED, complete: false, status: 'DRAFT', client });
    return fullProfile(id);
  },

  /**
   * D1.3: the stored profile must be complete (422 lists what is missing); it goes to Pending Verification.
   * Administrators are not notified (no admin notification channel exists yet): it appears in the Profile
   * Verification queue, oldest submission first.
   */
  async submit(access: AccessContext, id: string, client: ClientInfo) {
    const d = await loadDistributor(id);
    if (d.verificationStatus === 'PENDING_VERIFICATION') throw new ConflictError(UNDER_VERIFICATION);
    if (d.verificationStatus === 'APPROVED') throw new ConflictError('Your profile is already approved');
    const missing = missingFields(d, d.fieldOfficers.length);
    if (missing.length) {
      throw new ValidationError(
        missing.map((f) => ({
          field: f,
          message: f === 'fieldOfficers' ? 'Add at least one field officer' : `${FIELD_LABELS[f]} is required`,
        })),
        'Complete your profile before submitting it',
      );
    }
    if (d.familyMobile === d.mobile)
      throw new ValidationError([{ field: 'familyMobile', message: 'The family mobile must differ from the registered mobile' }]);
    await assertVillage(d.villageId, 'villageId');
    const snapshot = profileValues(d);
    await prisma.$transaction(async (tx) => {
      await lockDistributor(tx, id, d.updatedAt);
      await tx.distributorProfile.update({
        where: { id },
        // The rejection remarks were shown until now; a new submission starts clean.
        data: {
          verificationStatus: 'PENDING_VERIFICATION',
          verificationRemarks: null,
          submittedAt: new Date(),
          updatedById: access.userId,
        },
      });
      await tx.distributorVerification.create({
        data: { distributorId: id, action: 'SUBMITTED', snapshot: snapshot as object, actorId: access.userId },
      });
      await audit(
        access,
        ProfileAudit.SUBMITTED,
        { type: ENTITY, id },
        { oldValues: { verificationStatus: d.verificationStatus }, newValues: { verificationStatus: 'PENDING_VERIFICATION' } },
        client,
        tx,
      );
    });
    return fullProfile(id);
  },

  /** D1.5: approved profile (403 PROFILE_NOT_APPROVED otherwise), non-sensitive fields only (the schema refuses sensitive keys). */
  async update(access: AccessContext, id: string, input: DirectEditInput, client: ClientInfo) {
    const d = await loadDistributor(id);
    assertApproved(d.verificationStatus);
    await saveProfile(access, d, input as BusinessProfileInput, { action: ProfileAudit.UPDATED, complete: true, client });
    return fullProfile(id);
  },

  /** D1.4: may this mobile be added as one of the caller's field officers? */
  async checkMobile(id: string, mobile: string) {
    const d = await prisma.distributorProfile.findUniqueOrThrow({ where: { id }, select: { mobile: true } });
    if (mobile === d.mobile)
      return { available: false, message: 'This is your registered mobile. A field officer needs a mobile of their own.' };
    const fo = await prisma.distributorFieldOfficer.findUnique({ where: { mobile }, select: { distributorId: true } });
    if (!fo) return { available: true, message: 'This mobile is available' };
    if (fo.distributorId === id) return { available: true, message: 'Already one of your field officers' };
    return { available: false, message: 'This mobile is already a field officer of another distributor' };
  },

  /** D1.7: own change requests, newest first. */
  async changeRequests(id: string, q: OwnChangeRequestsQuery) {
    const where = { distributorId: id };
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await prisma.$transaction([
      prisma.profileChangeRequest.findMany({ where, include: changeRequestInclude, orderBy: { createdAt: 'desc' }, skip, take }),
      prisma.profileChangeRequest.count({ where }),
    ]);
    return paginated(await changeRequestDtos(rows), total, q.page, q.limit);
  },

  /**
   * D1.6: request a change of sensitive fields of the approved profile. One pending request at a time; the
   * current values stay in use until an administrator approves it. Values equal to the profile are dropped.
   */
  async createChangeRequest(access: AccessContext, id: string, input: CreateChangeRequestInput, client: ClientInfo) {
    const d = await loadDistributor(id);
    assertApproved(d.verificationStatus);
    const pending = () => prisma.profileChangeRequest.findFirst({ where: { distributorId: id, status: 'PENDING' }, select: { id: true } });
    const PENDING_MSG = 'You already have a pending change request. Wait for the decision or cancel it first.';
    if (await pending()) throw new ConflictError(PENDING_MSG);
    const current = profileValues(d);
    let fields = changedFields(current, input.changes as Record<string, unknown>);
    // The map pin moves as one: latitude and longitude are always requested together.
    if (fields.includes('latitude') || fields.includes('longitude')) fields = [...new Set([...fields, 'latitude', 'longitude'])];
    if (!fields.length) throw new BadRequestError('The requested values are the same as your profile');
    const changes = pick(input.changes as Record<string, unknown>, fields);
    const previous = pick(current, fields);
    await assertVillage(changes.villageId as string | undefined, 'body.changes.villageId');
    const requestId = await prisma.$transaction(async (tx) => {
      await lockDistributor(tx, id, d.updatedAt);
      if (await tx.profileChangeRequest.findFirst({ where: { distributorId: id, status: 'PENDING' }, select: { id: true } }))
        throw new ConflictError(PENDING_MSG);
      const r = await tx.profileChangeRequest.create({
        data: {
          distributorId: id,
          changes: changes as object,
          previous: previous as object,
          note: input.note ?? null,
          requestedById: access.userId,
        },
      });
      await attachChangeFiles(access, r.id, changes, tx);
      await audit(
        access,
        ProfileAudit.CHANGE_REQUESTED,
        { type: CR_ENTITY, id: r.id },
        { oldValues: previous, newValues: { ...changes, distributorId: id, note: input.note ?? null } },
        client,
        tx,
      );
      return r.id;
    });
    return changeRequestDto(requestId);
  },

  /** The distributor withdraws its own pending request. */
  async cancelChangeRequest(access: AccessContext, id: string, requestId: string, client: ClientInfo) {
    const r = await prisma.profileChangeRequest.findUnique({ where: { id: requestId } });
    if (!r || r.distributorId !== id) throw new NotFoundError('Change request');
    if (r.status !== 'PENDING') throw new BadRequestError('Only a pending change request can be cancelled');
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_profile_change_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
      const locked = await tx.profileChangeRequest.findUniqueOrThrow({ where: { id: requestId } });
      if (locked.status !== 'PENDING') throw new ConflictError('This change request was decided in the meantime. Reload it.');
      await tx.profileChangeRequest.update({
        where: { id: requestId },
        data: { status: 'CANCELLED', decidedById: access.userId, decidedAt: new Date() },
      });
      await audit(
        access,
        ProfileAudit.CHANGE_CANCELLED,
        { type: CR_ENTITY, id: requestId },
        { oldValues: { status: 'PENDING' }, newValues: { status: 'CANCELLED', distributorId: id } },
        client,
        tx,
      );
    });
    return changeRequestDto(requestId);
  },
};
