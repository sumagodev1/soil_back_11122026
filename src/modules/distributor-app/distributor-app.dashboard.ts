import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { progressService } from '../content/content.progress';
import { addDays, istStart } from '../field-work/field.shared';
import { signedDownloadUrl } from '../files/files.service';
import { todayIst } from '../profiles/profiles.shared';
import { newFarmerIds } from './distributor-app.farmers';

/**
 * Distributor app D3.1 dashboard (PRD Module 5): own data only, every count from the server; month cards are the
 * current IST calendar month. Quick actions follow the caller's role (tier) settings.
 */
export const QUICK_ACTIONS = [
  'FARMER_SALE',
  'PLACE_ORDER',
  'ADD_FARMER',
  'RECORD_FARM_VISIT',
  'RAISE_VISIT_REQUEST',
  'MY_NETWORK',
  'RAISE_QUERY',
] as const;
type QuickAction = (typeof QUICK_ACTIONS)[number];

/** First instant of the IST calendar month of `day` (YYYY-MM-DD) and of the next month. */
function monthRange(day: string) {
  const [y, m] = day.split('-').map(Number) as [number, number];
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  return { from: istStart(`${day.slice(0, 7)}-01`), to: istStart(next) };
}

export const distributorDashboardService = {
  async get(access: AccessContext, me: string, baseUrl: string) {
    const now = new Date();
    const today = todayIst(now);
    const month = monthRange(today);
    const d = await prisma.distributorProfile.findUniqueOrThrow({
      where: { id: me },
      select: {
        businessName: true,
        ownerName: true,
        parentId: true,
        dateOfBirth: true,
        selfPhotoKey: true,
        tier: {
          select: { name: true, canAddFarmers: true, canSellToFarmers: true, canOrderFromMainCompany: true, seniorVisit: true },
        },
      },
    });
    const [
      unread,
      ordersPlaced,
      ordersReceivedPending,
      sales,
      farmersTotal,
      newIds,
      tasksPending,
      tasksOverdue,
      visitRequestsPending,
      learning,
      meetings,
      nextMeeting,
    ] = await Promise.all([
      prisma.notification.count({ where: { userId: access.userId, readAt: null } }),
      prisma.order.count({ where: { buyerId: me, status: { not: 'DRAFT' }, submittedAt: { gte: month.from, lt: month.to } } }),
      prisma.order.count({ where: { supplierType: 'DISTRIBUTOR', supplierId: me, status: 'SUBMITTED' } }),
      prisma.farmerSale.aggregate({
        where: { distributorId: me, confirmedAt: { gte: month.from, lt: month.to } },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      prisma.farmerProfile.count({ where: { distributorId: me, deletedAt: null } }),
      newFarmerIds(me),
      prisma.distributorTask.count({
        where: { distributorId: me, status: 'PENDING', dueAt: { gte: istStart(today), lt: istStart(addDays(today, 1)) } },
      }),
      prisma.distributorTask.count({ where: { distributorId: me, status: 'OVERDUE' } }),
      prisma.seniorVisitRequest.count({ where: { recipientId: me, status: 'PENDING' } }),
      progressService.forProfile('distributor', me),
      prisma.meeting.count({ where: upcoming(me, now) }),
      prisma.meeting.findFirst({
        where: upcoming(me, now),
        select: { id: true, title: true, startAt: true },
        orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const pending = learning.items.filter((i) => i.status !== 'COMPLETED');
    const pendingLearning = {
      videos: pending.filter((i) => i.kind === 'DIST_VIDEO').length,
      articles: pending.filter((i) => i.kind === 'DIST_ARTICLE').length,
    };
    const birthday = !!d.dateOfBirth && d.dateOfBirth.toISOString().slice(5, 10) === today.slice(5);

    const allowed: Record<QuickAction, boolean> = {
      FARMER_SALE: d.tier.canSellToFarmers,
      PLACE_ORDER: d.tier.canOrderFromMainCompany || !!d.parentId,
      ADD_FARMER: d.tier.canAddFarmers,
      RECORD_FARM_VISIT: d.tier.canAddFarmers,
      RAISE_VISIT_REQUEST: !!d.parentId && (d.tier.seniorVisit === 'RAISE' || d.tier.seniorVisit === 'BOTH'),
      MY_NETWORK: true,
      RAISE_QUERY: true,
    };

    return {
      header: {
        firmName: d.businessName,
        name: d.ownerName,
        role: d.tier.name,
        photoUrl: d.selfPhotoKey ? signedDownloadUrl(d.selfPhotoKey, baseUrl) : null,
        unreadNotifications: unread,
      },
      cards: {
        ordersPlaced,
        ordersReceivedPending,
        farmerSalesThisMonth: { count: sales._count._all, amount: Number(sales._sum.totalAmount ?? 0) },
        myFarmers: { total: farmersTotal, new: newIds.length },
        todayTasks: { pending: tasksPending, overdue: tasksOverdue },
        visitRequestsPending,
        pendingLearning,
        upcomingMeetings: meetings,
        nextMeeting: nextMeeting ? { meetingId: nextMeeting.id, title: nextMeeting.title, startAt: nextMeeting.startAt } : null,
      },
      banners: { pendingLearning: pendingLearning.videos + pendingLearning.articles > 0, birthday },
      quickActions: QUICK_ACTIONS.filter((a) => allowed[a]),
      lastUpdatedAt: now,
    };
  },
};

/** Meetings this distributor is a target of that are still to come or running (as the D13.1 Upcoming tab). */
const upcoming = (me: string, now: Date) => ({
  app: 'DISTRIBUTOR' as const,
  status: 'SCHEDULED' as const,
  endAt: { gt: now },
  targets: { some: { distributorId: me } },
});
