import type { FarmerPriority } from '@prisma/client';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../database/prisma';
import { validate } from '../../middleware/validate';
import { requireAccess } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo, type ClientInfo } from '../../utils/requestContext';
import { upsertAppAccount } from '../app-auth/app-auth.accounts';
import { APP_LANGUAGES } from '../app-auth/app-auth.validator';
import { appWhere } from '../common-app/common-app.notifications';
import { officerNewFarmerIds } from './officer-farmers.service';
import { addDays, fullName, istStart } from '../field-work/field.shared';
import { signedDownloadUrl } from '../files/files.service';
import { apiBase } from '../files/uploads.routes';
import { OfficerAudit } from '../officers/officers.service';
import { todayIst } from '../profiles/profiles.shared';

/**
 * Officer App API O1.1 profile, O1.2 language and O1.3 dashboard (PRD Modules 2–3). Mounted inside officerAppRouter
 * (after authenticate + ownOfficer): res.locals.officerId is the caller's own live ACTIVE officer profile with login on,
 * so every figure is the caller's own data. Read-only except the language (the Officer never edits the profile).
 */
export const officerProfileRouter = Router();

export const officerLanguageSchema = z.strictObject({
  language: z.enum(APP_LANGUAGES, 'Choose Marathi, Hindi or English.'),
});
export type OfficerLanguageInput = z.infer<typeof officerLanguageSchema>;

/** O1.3 todayWork: at most this many of today's tasks (by end time). */
export const TODAY_WORK_LIMIT = 5;
const HIGH_OR_CRITICAL: FarmerPriority[] = ['HIGH', 'CRITICAL'];
const OPEN_ASSIGNED = ['ASSIGNED', 'NOT_COMPLETED'] as const;
const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** The Monday (YYYY-MM-DD, IST) of the IST week of `day`. */
function weekStart(day: string) {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(day, -((dow + 6) % 7));
}

const languageOf = async (userId: string) =>
  (await prisma.appAccount.findUnique({ where: { app_userId: { app: 'OFFICER', userId } }, select: { language: true } }))?.language ?? null;

export const officerProfileService = {
  /** O1.1: the read-only profile (DOB / address are shown only here), associated Districts and own counts. */
  async profile(userId: string, officerId: string, baseUrl: string) {
    const [o, farmers, distributors, language] = await Promise.all([
      prisma.officerProfile.findUniqueOrThrow({
        where: { id: officerId },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          employeeId: true,
          photoKey: true,
          mobile: true,
          email: true,
          dateOfBirth: true,
          address: true,
          designation: { select: { id: true, name: true, isActive: true, deletedAt: true } },
          areas: { select: { location: { select: { id: true, name: true } } } },
        },
      }),
      prisma.farmerProfile.count({ where: { officerId, deletedAt: null } }),
      prisma.distributorProfile.count({ where: { officerId, deletedAt: null } }),
      languageOf(userId),
    ]);
    const d = o.designation;
    return {
      id: o.id,
      name: fullName(o),
      employeeId: o.employeeId,
      photoUrl: o.photoKey ? signedDownloadUrl(o.photoKey, baseUrl) : null,
      position: d ? { id: d.id, name: d.name, isActive: d.isActive && !d.deletedAt } : null,
      countryCode: '+91',
      mobile: o.mobile,
      email: o.email,
      dateOfBirth: ymd(o.dateOfBirth),
      address: o.address,
      associatedDistricts: o.areas.map((a) => a.location).sort((x, y) => x.name.localeCompare(y.name)),
      counts: { assignedFarmers: farmers, assignedDistributors: distributors },
      language,
    };
  },

  /**
   * O1.2: the Officer app language lives in sct_app_accounts (OFFICER, registered mobile, user): A3 / A4 `user.language`
   * and the push / notification language read it from there. Unchanged value → no write, no audit.
   */
  async language(userId: string, officerId: string, input: OfficerLanguageInput, client: ClientInfo) {
    const [o, account] = await Promise.all([
      prisma.officerProfile.findUniqueOrThrow({ where: { id: officerId }, select: { mobile: true } }),
      prisma.appAccount.findUnique({ where: { app_userId: { app: 'OFFICER', userId } }, select: { mobile: true, language: true } }),
    ]);
    if (account?.language === input.language && account.mobile === o.mobile) return { language: input.language };
    await prisma.$transaction(async (tx) => {
      await upsertAppAccount(tx, 'OFFICER', o.mobile, userId, input.language);
      await auditService.log(
        {
          actorId: userId,
          action: OfficerAudit.UPDATED,
          entityType: 'officer',
          entityId: officerId,
          oldValues: { language: account?.language ?? null },
          newValues: { language: input.language, via: 'officer-app' },
          client,
        },
        tx,
      );
    });
    return { language: input.language };
  },

  /**
   * O1.3: every card of O05, own data only, counted on the server with the same rules as the lists they open
   * (O2.1 tabs, O4.1 isNew, O4.7 OPEN, O5.1 / O5.3, O6.1, O7.1, O8.1, C17 unread count).
   */
  async dashboard(userId: string, officerId: string, baseUrl: string) {
    const now = new Date();
    const today = todayIst(now);
    const dayFrom = istStart(today);
    const dayTo = istStart(addDays(today, 1));
    const officer = { officerId };
    const [o, newFarmerIds, notificationWhere] = await Promise.all([
      prisma.officerProfile.findUniqueOrThrow({
        where: { id: officerId },
        select: { firstName: true, lastName: true, photoKey: true, designation: { select: { name: true } } },
      }),
      officerNewFarmerIds(officerId, undefined, now),
      appWhere('OFFICER', userId),
    ]);
    const [
      unread,
      tasksToday,
      pending,
      inProgress,
      completedToday,
      overdue,
      todayWork,
      farmersTotal,
      farmersNew,
      openEnquiries,
      visitsThisWeek,
      assignedPending,
      criticalPending,
      assignedDistributors,
      weekly,
    ] = await Promise.all([
      prisma.notification.count({ where: { AND: [notificationWhere, { readAt: null }] } }),
      prisma.officerTask.count({ where: { ...officer, status: { not: 'CANCELLED' }, startAt: { lt: dayTo }, endAt: { gte: dayFrom } } }),
      prisma.officerTask.count({ where: { ...officer, status: 'PENDING' } }),
      prisma.officerTask.count({ where: { ...officer, status: 'IN_PROGRESS' } }),
      prisma.officerTask.count({
        where: { ...officer, status: { in: ['COMPLETED', 'COMPLETED_LATE'] }, completedAt: { gte: dayFrom, lt: dayTo } },
      }),
      prisma.officerTask.count({ where: { ...officer, status: 'OVERDUE' } }),
      prisma.officerTask.findMany({
        where: { ...officer, status: { not: 'CANCELLED' }, endAt: { gte: dayFrom, lt: dayTo } },
        select: { id: true, title: true, status: true, endAt: true },
        orderBy: [{ endAt: 'asc' }, { id: 'asc' }],
        take: TODAY_WORK_LIMIT,
      }),
      prisma.farmerProfile.count({ where: { ...officer, deletedAt: null } }),
      Promise.resolve(newFarmerIds.length),
      prisma.farmerEnquiry.count({ where: { ...officer, status: 'OPEN' } }),
      prisma.officerVisit.count({ where: { ...officer, visitedAt: { gte: istStart(weekStart(today)), lt: dayTo } } }),
      prisma.assignedVisit.count({ where: { ...officer, status: { in: [...OPEN_ASSIGNED] } } }),
      prisma.farmerPriorityRecord.count({
        where: { farmer: { officerId, deletedAt: null }, priority: { in: HIGH_OR_CRITICAL }, followUpStatus: 'PENDING' },
      }),
      prisma.distributorProfile.count({ where: { ...officer, deletedAt: null } }),
      prisma.weeklyReport.findFirst({
        where: officer,
        select: { submittedAt: true, status: true },
        orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
      }),
    ]);
    return {
      header: {
        name: fullName(o),
        position: o.designation?.name ?? null,
        photoUrl: o.photoKey ? signedDownloadUrl(o.photoKey, baseUrl) : null,
        unreadNotifications: unread,
      },
      tasks: { today: tasksToday, pending, inProgress, completedToday, overdue },
      todayWork: todayWork.map((t) => ({ taskId: t.id, title: t.title, status: t.status, endAt: t.endAt })),
      farmers: { total: farmersTotal, new: farmersNew, openEnquiries },
      visits: { thisWeek: visitsThisWeek, assignedPending },
      criticalFarmersPending: criticalPending,
      assignedDistributors,
      weeklyReport: weekly ? { lastSubmittedAt: weekly.submittedAt, status: weekly.status } : null,
      lastUpdatedAt: now,
    };
  },
};

const me = (res: Response) => String(res.locals.officerId);

officerProfileRouter.get('/profile', async (req: Request, res: Response) => {
  sendSuccess(res, await officerProfileService.profile(requireAccess(req).userId, me(res), apiBase(req)));
});

officerProfileRouter.put('/profile/language', validate({ body: officerLanguageSchema }), async (req: Request, res: Response) => {
  const data = await officerProfileService.language(
    requireAccess(req).userId,
    me(res),
    req.body as OfficerLanguageInput,
    getClientInfo(req),
  );
  sendSuccess(res, data, { message: 'Language updated.' });
});

officerProfileRouter.get('/dashboard', async (req: Request, res: Response) => {
  sendSuccess(res, await officerProfileService.dashboard(requireAccess(req).userId, me(res), apiBase(req)));
});
