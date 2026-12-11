import type { Prisma, SeniorVisitRequest, SeniorVisitStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { AppError, ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { distributorUsers, nameIn } from '../field-work/field.shared';
import {
  activeMaster,
  assertSameSubmission,
  dateOnly,
  dayLabel,
  dayOf,
  isUniqueViolation,
  ndayOf,
  PURPOSE_LISTS,
} from '../field-work/visits.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { todayIst } from '../profiles/profiles.shared';
import { seniorHistory } from './farm-visits.shared';
import type { MyVisitRequestsQuery, RaiseVisitRequestInput } from './farm-visits.validator';

/**
 * Distributor App Module 14 (D12.1–D12.8): visit requests to a senior on the requester's parent chain. Only the
 * requester and the recipient see a request (the original recipient keeps it after hierarchy changes).
 */
const forbidden = (message: string) => new AppError(403, 'FORBIDDEN', message);
const NO_ACCESS = 'You do not have access to this visit request.';
const MAX_LEVELS = 10;
const STATUS_LABEL: Record<SeniorVisitStatus, string> = {
  PENDING: 'Pending',
  ACCEPTED: 'Accepted',
  REJECTED: 'Rejected',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};
const party = { select: { id: true, ownerName: true, businessName: true, userId: true } } as const;
const brief = (d: { id: string; ownerName: string; businessName: string }) => ({
  distributorId: d.id,
  name: d.ownerName,
  firmName: d.businessName,
});

/** D12.1 — seniors who may receive a request: ancestors (nearest first) that are live, ACTIVE and RECEIVE / BOTH. */
async function seniorsOf(db: Prisma.TransactionClient, distributorId: string) {
  const me = await db.distributorProfile.findUnique({
    where: { id: distributorId },
    select: { parentId: true, tier: { select: { seniorVisit: true } } },
  });
  if (!me || (me.tier.seniorVisit !== 'RAISE' && me.tier.seniorVisit !== 'BOTH')) return [];
  const out: { id: string; ownerName: string; businessName: string; tierName: string; isDirectParent: boolean }[] = [];
  const seen = new Set<string>([distributorId]);
  let next = me.parentId;
  for (let level = 0; next && level < MAX_LEVELS && !seen.has(next); level++) {
    seen.add(next);
    const p = await db.distributorProfile.findUnique({
      where: { id: next },
      select: {
        id: true,
        ownerName: true,
        businessName: true,
        parentId: true,
        deletedAt: true,
        accountStatus: true,
        tier: { select: { name: true, seniorVisit: true } },
      },
    });
    if (!p) break;
    if (!p.deletedAt && p.accountStatus === 'ACTIVE' && (p.tier.seniorVisit === 'RECEIVE' || p.tier.seniorVisit === 'BOTH'))
      out.push({ id: p.id, ownerName: p.ownerName, businessName: p.businessName, tierName: p.tier.name, isDirectParent: level === 0 });
    next = p.parentId;
  }
  return out;
}

async function lockRequest(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_senior_visit_requests WHERE id = ${id}::uuid FOR UPDATE`;
  const r = await tx.seniorVisitRequest.findUnique({ where: { id }, include: { purpose: { select: { name: true } } } });
  if (!r) throw new NotFoundError('Visit request');
  return r;
}

async function notifyParty(
  tx: Prisma.TransactionClient,
  distributorId: string,
  template: string,
  vars: Record<string, string>,
  visitRequestId: string,
) {
  const users = await distributorUsers(tx, [distributorId]);
  const userId = users.get(distributorId);
  if (userId)
    await notify({ template, userIds: [userId], vars, deepLink: { screen: 'VISIT_REQUEST_DETAILS', params: { visitRequestId } } }, tx);
}

type Action = 'cancel' | 'accept' | 'reject' | 'complete';
const RULES: Record<Action, { by: 'requester' | 'recipient'; from: SeniorVisitStatus; to: SeniorVisitStatus }> = {
  cancel: { by: 'requester', from: 'PENDING', to: 'CANCELLED' },
  accept: { by: 'recipient', from: 'PENDING', to: 'ACCEPTED' },
  reject: { by: 'recipient', from: 'PENDING', to: 'REJECTED' },
  complete: { by: 'recipient', from: 'ACCEPTED', to: 'COMPLETED' },
};

export const seniorRequestsAppService = {
  async recipients(distributorId: string) {
    return (await seniorsOf(prisma, distributorId)).map((s) => ({
      distributorId: s.id,
      name: s.ownerName,
      firmName: s.businessName,
      role: s.tierName,
      isDirectParent: s.isDirectParent,
    }));
  },

  /** D12.2. A repeat with the same Idempotency-Key returns the first result. */
  async raise(distributorId: string, input: RaiseVisitRequestInput, key: string | undefined) {
    const sent = { ...input };
    const repeat = async () => {
      if (!key) return null;
      const r = await prisma.seniorVisitRequest.findUnique({
        where: { requesterId_idempotencyKey: { requesterId: distributorId, idempotencyKey: key } },
        include: { recipient: party },
      });
      if (!r) return null;
      assertSameSubmission(
        {
          recipientId: r.recipientId,
          purposeId: r.purposeId,
          preferredDate: dayOf(r.preferredDate),
          villageId: r.villageId,
          description: r.description,
        },
        sent,
      );
      return { data: { visitRequestId: r.id, status: r.status }, message: `Visit request sent to ${r.recipient.ownerName}.` };
    };
    const before = await repeat();
    if (before) return before;
    try {
      return await afterCommitPushes(() =>
        prisma.$transaction(async (tx) => {
          const seniors = await seniorsOf(tx, distributorId);
          const senior = seniors.find((s) => s.id === input.recipientId);
          if (!senior) throw forbidden('You can only send a visit request to a senior on your network.');
          const issues: ErrorDetail[] = [];
          if (!(await activeMaster(tx, input.purposeId, PURPOSE_LISTS.request)))
            issues.push({ field: 'body.purposeId', message: 'Choose a purpose.' });
          if (input.preferredDate < todayIst())
            issues.push({ field: 'body.preferredDate', message: 'Preferred date cannot be in the past.' });
          const village = await tx.location.findUnique({
            where: { id: input.villageId },
            select: { level: true, isActive: true, deletedAt: true },
          });
          if (!village || village.level !== 'VILLAGE' || !village.isActive || village.deletedAt)
            issues.push({ field: 'body.villageId', message: 'Choose a village.' });
          if (issues.length) throw new ValidationError(issues);
          const r = await tx.seniorVisitRequest.create({
            data: {
              requesterId: distributorId,
              recipientId: senior.id,
              purposeId: input.purposeId,
              preferredDate: dateOnly(input.preferredDate),
              villageId: input.villageId,
              description: input.description,
              idempotencyKey: key ?? null,
            },
            include: { purpose: { select: { name: true } }, requester: party },
          });
          await notifyParty(
            tx,
            senior.id,
            'VISIT_REQUEST_CREATED',
            { requesterName: r.requester.ownerName, purpose: r.purpose.name, preferredDate: dayLabel(input.preferredDate) },
            r.id,
          );
          return { data: { visitRequestId: r.id, status: r.status }, message: `Visit request sent to ${senior.ownerName}.` };
        }),
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        const again = await repeat();
        if (again) return again;
      }
      throw e;
    }
  },

  /** D12.3 */
  async list(distributorId: string, q: MyVisitRequestsQuery) {
    const where: Prisma.SeniorVisitRequestWhereInput = {
      ...(q.box === 'RAISED' ? { requesterId: distributorId } : { recipientId: distributorId }),
      ...(q.status ? { status: q.status } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.seniorVisitRequest.findMany({
        where,
        include: {
          purpose: { select: { name: true, translations: true } },
          requester: party,
          recipient: party,
          village: { select: { name: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.seniorVisitRequest.count({ where }),
    ]);
    const items = rows.map((r) => ({
      visitRequestId: r.id,
      purpose: nameIn(r.purpose, q.lang),
      requester: q.box === 'RECEIVED' ? brief(r.requester) : null,
      recipient: q.box === 'RAISED' ? brief(r.recipient) : null,
      preferredDate: dayOf(r.preferredDate),
      village: r.village.name,
      status: r.status,
      plannedVisitDate: ndayOf(r.plannedVisitDate),
      createdAt: r.createdAt,
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** D12.4 */
  async get(distributorId: string, id: string, lang = 'en') {
    const r = await prisma.seniorVisitRequest.findUnique({
      where: { id },
      include: {
        purpose: { select: { name: true, translations: true } },
        requester: party,
        recipient: party,
        village: { select: { name: true } },
      },
    });
    if (!r) throw new NotFoundError('Visit request');
    const isRequester = r.requesterId === distributorId;
    const isRecipient = r.recipientId === distributorId;
    if (!isRequester && !isRecipient) throw forbidden(NO_ACCESS);
    const allowedActions: string[] = [];
    if (isRequester && r.status === 'PENDING') allowedActions.push('CANCEL');
    if (isRecipient && r.status === 'PENDING') allowedActions.push('ACCEPT', 'REJECT');
    if (isRecipient && r.status === 'ACCEPTED') allowedActions.push('COMPLETE');
    return {
      visitRequestId: r.id,
      purpose: nameIn(r.purpose, lang),
      requester: brief(r.requester),
      recipient: brief(r.recipient),
      preferredDate: dayOf(r.preferredDate),
      village: r.village.name,
      description: r.description,
      status: r.status,
      plannedVisitDate: ndayOf(r.plannedVisitDate),
      reason: r.rejectReason,
      remarks: r.completionRemarks,
      history: seniorHistory(r),
      allowedActions,
    };
  },

  /** D12.5–D12.8: state + party checks under a row lock; the other party is told. */
  async act(distributorId: string, id: string, action: Action, body: { plannedVisitDate?: string; reason?: string; remarks?: string }) {
    const rule = RULES[action];
    if (action === 'accept' && body.plannedVisitDate! < todayIst())
      throw new ValidationError([{ field: 'body.plannedVisitDate', message: 'Planned visit date cannot be in the past.' }]);
    return afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const r: SeniorVisitRequest & { purpose: { name: string } } = await lockRequest(tx, id);
        const isParty = rule.by === 'requester' ? r.requesterId === distributorId : r.recipientId === distributorId;
        if (!isParty) {
          if (r.requesterId !== distributorId && r.recipientId !== distributorId) throw forbidden(NO_ACCESS);
          throw forbidden(
            rule.by === 'requester'
              ? 'Only the requester can cancel this visit request.'
              : 'Only the recipient can update this visit request.',
          );
        }
        if (r.status !== rule.from) throw new ConflictError(`This visit request is no longer ${rule.from.toLowerCase()}.`);
        const now = new Date();
        const data: Prisma.SeniorVisitRequestUpdateInput = { status: rule.to };
        if (action === 'cancel') data.cancelledAt = now;
        if (action === 'accept') Object.assign(data, { acceptedAt: now, plannedVisitDate: dateOnly(body.plannedVisitDate!) });
        if (action === 'reject') Object.assign(data, { rejectedAt: now, rejectReason: body.reason });
        if (action === 'complete') Object.assign(data, { completedAt: now, completionRemarks: body.remarks ?? null });
        const u = await tx.seniorVisitRequest.update({ where: { id }, data, include: { requester: party, recipient: party } });
        if (action === 'cancel') {
          await notifyParty(
            tx,
            u.recipientId,
            'VISIT_REQUEST_CANCELLED',
            { requesterName: u.requester.ownerName, purpose: r.purpose.name },
            id,
          );
        } else {
          const reason =
            action === 'accept'
              ? `Planned visit date: ${dayLabel(body.plannedVisitDate!)}.`
              : action === 'reject'
                ? `Reason: ${body.reason}`
                : (body.remarks ?? '');
          await notifyParty(
            tx,
            u.requesterId,
            'VISIT_REQUEST_STATUS',
            { recipientName: u.recipient.ownerName, status: STATUS_LABEL[rule.to], reason },
            id,
          );
        }
        return {
          visitRequestId: id,
          status: u.status,
          ...(action === 'accept' ? { plannedVisitDate: ndayOf(u.plannedVisitDate) } : {}),
        };
      }),
    );
  },
};
