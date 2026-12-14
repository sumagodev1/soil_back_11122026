import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { logger } from '../../utils/logger';
import { liveOf } from '../content/content.service';
import { farmerVisitsAppService } from '../farm-visits/farm-visits.app';
import { signedDownloadUrl } from '../files/files.service';
import { meetingsAppService } from '../meetings/meetings.app';
import { centreService } from '../notifications/centre.service';
import { apiStatus, dayOf, inLang, statusWhere, tally, today } from '../schedules/schedules.shared';
import { weatherService } from './dashboard.weather';
import { educationService } from './education.service';
import type { AppLang } from './education.validator';
import type { OwnFarmer } from './farmer-app.service';

/**
 * Farmer App home (F4.1): one call with every dashboard block. Blocks load independently (Promise.allSettled): a
 * failed object block becomes { error: true }, a failed list [], a failed number null, and its key is listed in
 * failedBlocks. Only the auth / own-farmer guard can fail the whole call.
 */
const MAX_TODAY = 20;
const MAX_BANNERS = 10;

const activityInclude = {
  scheduleActivity: { select: { title: true } },
  plantation: { select: { id: true, crop: { select: { name: true, translations: true } }, farm: { select: { name: true } } } },
} satisfies Prisma.PlantationActivityInclude;
type ActivityRow = Prisma.PlantationActivityGetPayload<{ include: typeof activityInclude }>;

/** Crop masters keep { mr, hi } name strings; English = name. */
const cropName = (c: { name: string; translations: unknown }, lang: AppLang) => {
  const t = (c.translations ?? {}) as Record<string, unknown>;
  const v = t[lang];
  return (typeof v === 'string' && v) || (v && typeof v === 'object' && (v as { name?: string }).name) || c.name;
};

function activityCard(r: ActivityRow, lang: AppLang, todayDay: string) {
  return {
    activityId: r.id,
    title: inLang(r.scheduleActivity.title, lang),
    plantationId: r.plantation.id,
    plantationName: `${cropName(r.plantation.crop, lang)} – ${r.plantation.farm.name}`,
    dueDate: dayOf(r.dueDate),
    status: apiStatus(r, todayDay),
  };
}

/** Doc §9.13 parameter names for the banner screens that differ from the admin's (contentId). */
function bannerLink(screen: unknown, params: unknown) {
  if (typeof screen !== 'string' || !screen || screen === 'NONE') return null;
  const p = { ...((params ?? {}) as Record<string, unknown>) };
  if ((screen === 'KNOWLEDGE_VIDEO' || screen === 'KNOWLEDGE_ARTICLE') && 'contentId' in p) {
    p[screen === 'KNOWLEDGE_VIDEO' ? 'videoId' : 'articleId'] = p.contentId;
    delete p.contentId;
  }
  return { screen, params: p };
}

async function farmerBlock(me: OwnFarmer, base: string) {
  const f = await prisma.farmerProfile.findUniqueOrThrow({
    where: { id: me.id },
    select: { firstName: true, photoKey: true, language: true, village: { select: { name: true } } },
  });
  return {
    name: f.firstName,
    photoUrl: f.photoKey ? signedDownloadUrl(f.photoKey, base) : null,
    initial: (f.firstName.trim()[0] ?? '').toUpperCase(),
    village: f.village.name,
    language: f.language,
  };
}

async function banners(lang: AppLang, base: string, todayDay: string) {
  const rows = await prisma.contentItem.findMany({
    where: { kind: 'BANNER', isLive: true },
    orderBy: [{ sequence: 'asc' }, { publishedAt: 'desc' }, { id: 'asc' }],
  });
  const out = [];
  for (const b of rows) {
    const s = liveOf(b);
    if (!s) continue;
    const start = s.startDate as string | null | undefined;
    const end = s.endDate as string | null | undefined;
    if (start && start > todayDay) continue;
    if (end && end < todayDay) continue;
    const images = (s.imageKeys ?? {}) as Record<string, string | undefined>;
    const key = images[lang] || images.en;
    if (!key) continue;
    out.push({ id: b.id, imageUrl: signedDownloadUrl(key, base), link: bannerLink(s.linkScreen, s.linkParams) });
    if (out.length >= MAX_BANNERS) break;
  }
  return out;
}

export const dashboardService = {
  async get(access: AccessContext, me: OwnFarmer, lang: AppLang, base: string) {
    const todayDay = today();
    const scheduleWhere: Prisma.PlantationActivityWhereInput = { farmerId: me.id, supersededAt: null, plantation: { deletedAt: null } };
    const activeWhere: Prisma.PlantationActivityWhereInput = {
      farmerId: me.id,
      supersededAt: null,
      plantation: { deletedAt: null, status: 'ACTIVE' },
    };
    const order: Prisma.PlantationActivityOrderByWithRelationInput[] = [{ dueDate: 'asc' }, { dayOffset: 'asc' }, { id: 'asc' }];

    const blocks = {
      farmer: () => farmerBlock(me, base),
      education: async () => {
        const s = await educationService.summary(me);
        return { pendingVideos: s.pendingVideos, pendingArticles: s.pendingArticles, showPopup: s.showPopup };
      },
      todayActivities: async () => {
        const rows = await prisma.plantationActivity.findMany({
          where: { ...activeWhere, OR: statusWhere(['DUE_TODAY'], todayDay) },
          include: activityInclude,
          orderBy: order,
          take: MAX_TODAY,
        });
        return rows.map((r) => activityCard(r, lang, todayDay));
      },
      nextActivity: async () => {
        const r = await prisma.plantationActivity.findFirst({
          where: { ...activeWhere, OR: statusWhere(['UPCOMING'], todayDay) },
          include: activityInclude,
          orderBy: order,
        });
        return r ? activityCard(r, lang, todayDay) : null;
      },
      activePlantations: () => prisma.plantation.count({ where: { farmerId: me.id, deletedAt: null, status: 'ACTIVE' } }),
      scheduleCounts: async () => {
        const rows = await prisma.plantationActivity.findMany({
          where: scheduleWhere,
          select: { status: true, dueDate: true, windowEndDate: true, missedBeforeRegistration: true, completedLate: true },
        });
        return tally(rows, todayDay).counts;
      },
      nextMeeting: async () => {
        const { items } = await meetingsAppService.list({ app: 'FARMER', profileId: me.id }, { tab: 'UPCOMING', page: 1, limit: 1 });
        const m = items[0] as
          { meetingId: string; title: string; startAt: Date; status: string; canJoin: boolean; joinOpensAt: unknown } | undefined;
        return m
          ? { meetingId: m.meetingId, title: m.title, startAt: m.startAt, status: m.status, canJoin: m.canJoin, joinOpensAt: m.joinOpensAt }
          : null;
      },
      nextFarmVisit: async () => {
        const { items } = await farmerVisitsAppService.list(me, { tab: 'UPCOMING', page: 1, limit: 1 });
        const v = items[0];
        return v ? { visitId: v.visitId, visitDate: v.visitDate, distributorName: v.distributor.firmName, status: v.status } : null;
      },
      weather: async () => {
        const w = await weatherService.forFarmer(me, {}, lang);
        return {
          locationLabel: w.locationLabel,
          coordinatesSource: w.coordinatesSource,
          updatedAt: w.updatedAt,
          tempC: w.current.tempC,
          condition: w.current.condition,
          conditionCode: w.current.conditionCode,
          humidityPct: w.current.humidityPct,
          windKmh: w.current.windKmh,
          rainChancePct: w.current.rainChancePct,
        };
      },
      banners: () => banners(lang, base, todayDay),
      unreadNotifications: async () => (await centreService.unreadCount(access)).count,
    } as const;

    /** What a failed block becomes. */
    const failed: Record<keyof typeof blocks, unknown> = {
      farmer: { error: true },
      education: { error: true },
      todayActivities: [],
      nextActivity: { error: true },
      activePlantations: null,
      scheduleCounts: { error: true },
      nextMeeting: { error: true },
      nextFarmVisit: { error: true },
      weather: { error: true },
      banners: [],
      unreadNotifications: null,
    };
    const keys = Object.keys(blocks) as (keyof typeof blocks)[];
    const results = await Promise.allSettled(keys.map((k) => blocks[k]()));
    const data: Record<string, unknown> = {};
    const failedBlocks: string[] = [];
    results.forEach((r, n) => {
      const k = keys[n]!;
      if (r.status === 'fulfilled') data[k] = r.value;
      else {
        data[k] = failed[k];
        failedBlocks.push(k);
        // A missing weather location is expected (no pin / village coordinates): not an error worth logging.
        const code = (r.reason as { code?: string })?.code;
        if (!(k === 'weather' && code === 'VALIDATION_ERROR')) logger.error({ err: r.reason, block: k }, 'Farmer dashboard block failed');
      }
    });
    return { ...data, failedBlocks };
  },
};
