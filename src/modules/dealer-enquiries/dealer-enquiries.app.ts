import type { DealerEnquiry } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { ConflictError } from '../../shared/errors/AppError';
import type { OwnFarmer } from '../farmer-app/farmer-app.service';
import { fullName } from '../field-work/field.shared';
import { assertSameSubmission, isUniqueViolation } from '../field-work/visits.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import {
  ACTIVE_STATUSES,
  DEALER_LINK,
  dealerAdmins,
  IN_PROGRESS,
  maskMobile,
  nextEnquiryNo,
  villagePathOf,
} from './dealer-enquiries.shared';
import { QUESTIONS, type SubmitEnquiryInput } from './dealer-enquiries.validator';

/**
 * Farmer App Module 19 (F12.4 / F12.5; step 19): "Become an SCT Dealer". One active enquiry per mobile number
 * (any farmer). Admin Remarks and the admin who changed a status are never returned here.
 */
const answersOf = (e: Pick<DealerEnquiry, 'existingSctUser' | 'farmerLicense' | 'krushisevaLicense' | 'nearestDistributor'>) => ({
  existingSctUser: e.existingSctUser,
  farmerLicense: e.farmerLicense,
  krushisevaLicense: e.krushisevaLicense,
  nearestDistributor: e.nearestDistributor,
});
const result = (e: DealerEnquiry) => ({ enquiryId: e.id, enquiryNo: e.enquiryNo, status: 'NEW' as const, submittedOn: e.submittedAt });

export const dealerEnquiriesAppService = {
  /** F12.4: applicant (from the profile), the latest enquiry with its status history, and the questions. */
  async form(me: OwnFarmer) {
    const f = await prisma.farmerProfile.findUniqueOrThrow({
      where: { id: me.id },
      select: { firstName: true, lastName: true, mobile: true, villageId: true },
    });
    const [path, latest, active] = await Promise.all([
      villagePathOf(prisma, f.villageId),
      prisma.dealerEnquiry.findFirst({
        where: { farmerId: me.id },
        orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }],
        include: { events: { select: { toStatus: true, at: true }, orderBy: [{ at: 'asc' }, { id: 'asc' }] } },
      }),
      prisma.dealerEnquiry.count({ where: { mobile: f.mobile, status: { in: ACTIVE_STATUSES } } }),
    ]);
    return {
      applicant: {
        name: fullName(f),
        mobileMasked: maskMobile(f.mobile),
        district: path.district?.name ?? null,
        taluka: path.taluka?.name ?? null,
      },
      currentEnquiry: latest
        ? {
            enquiryId: latest.id,
            enquiryNo: latest.enquiryNo,
            status: latest.status,
            submittedOn: latest.submittedAt,
            statusHistory: latest.events.map((e) => ({ status: e.toStatus, at: e.at })),
          }
        : null,
      canSubmitNew: active === 0,
      questions: QUESTIONS.map((q) => ({ questionId: q.questionId, text: q.text, options: [...q.options] })),
    };
  },

  /** F12.5 🔒: same Idempotency-Key + same answers → the first 201; different answers → 409 DUPLICATE_SUBMISSION. */
  async submit(me: OwnFarmer, input: SubmitEnquiryInput, key: string | undefined) {
    const repeat = async () => {
      if (!key) return null;
      const e = await prisma.dealerEnquiry.findUnique({ where: { farmerId_idempotencyKey: { farmerId: me.id, idempotencyKey: key } } });
      if (!e) return null;
      assertSameSubmission(answersOf(e), answersOf(input));
      return result(e);
    };
    const before = await repeat();
    if (before) return before;
    let mobile = '';
    try {
      return await afterCommitPushes(() =>
        prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${me.id}::uuid FOR UPDATE`;
          const f = await tx.farmerProfile.findUniqueOrThrow({
            where: { id: me.id },
            select: { firstName: true, lastName: true, mobile: true, villageId: true, createdById: true },
          });
          mobile = f.mobile;
          if (await tx.dealerEnquiry.count({ where: { mobile: f.mobile, status: { in: ACTIVE_STATUSES } } }))
            throw new ConflictError(IN_PROGRESS);
          const path = await villagePathOf(tx, f.villageId);
          const now = new Date();
          const name = fullName(f).slice(0, 201);
          const e = await tx.dealerEnquiry.create({
            data: {
              enquiryNo: await nextEnquiryNo(tx, now),
              farmerId: me.id,
              applicantName: name,
              mobile: f.mobile,
              villageId: path.village?.id ?? null,
              talukaId: path.taluka?.id ?? null,
              districtId: path.district?.id ?? null,
              ...answersOf(input),
              status: 'NEW',
              statusChangedAt: now,
              idempotencyKey: key ?? null,
              submittedAt: now,
            },
          });
          await tx.dealerEnquiryEvent.create({
            data: { enquiryId: e.id, fromStatus: null, toStatus: 'NEW', actorKind: 'FARMER', actorId: null, at: now },
          });
          await notify(
            {
              template: 'DEALER_ENQUIRY_ADMIN',
              userIds: await dealerAdmins(tx, f.createdById),
              vars: {
                enquiryNo: e.enquiryNo,
                farmerName: name,
                district: path.district?.name ?? '-',
                taluka: path.taluka?.name ?? '-',
              },
              deepLink: { screen: DEALER_LINK, params: { enquiryId: e.id } },
            },
            tx,
          );
          return result(e);
        }),
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        const again = await repeat();
        if (again) return again;
        // The partial unique index (one active enquiry per mobile) lost a race.
        if (mobile && (await prisma.dealerEnquiry.count({ where: { mobile, status: { in: ACTIVE_STATUSES } } })))
          throw new ConflictError(IN_PROGRESS);
      }
      throw e;
    }
  },
};
