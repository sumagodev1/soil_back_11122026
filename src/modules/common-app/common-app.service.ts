import type { LocationLevel, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AppError, ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { IMAGE_TOKEN } from '../content/content.catalog';
import { nameIn } from '../field-work/field.shared';
import { kindOf, PURPOSE_BY_CODE } from '../files/files.catalog';
import { DOWNLOAD_URL_TTL_SEC, filesService, maxBytes, signedDownloadUrl } from '../files/files.service';
import { locationsRepository } from '../locations/locations.repository';
import { todayIst } from '../profiles/profiles.shared';
import { inLang } from '../schedules/schedules.shared';
import { getSetting } from '../settings/settings.service';
import {
  APP_LANGUAGES,
  codeOf,
  COUNTRIES,
  FAQ_TITLE,
  KNOWLEDGE_TOPICS_SLUG,
  LAND_UNIT_FACTORS,
  MASTER_SLUGS,
  STORED_LEGAL_TYPES,
  VISIT_PURPOSES_SLUG,
  type AppKind,
  type AppLang,
  type LegalType,
} from './common-app.catalog';
import { geocoder } from './common-app.geocode';
import { semverLt, type AppCaller } from './common-app.shared';
import type { DistrictsQuery, MastersQuery, PresignInput, UpdateLegalPageInput, VillagesQuery } from './common-app.validator';

/** Common APIs (Farmer App API §4, C1–C21) shared by the Farmer, Distributor and Officer apps. */

const live = { isActive: true, deletedAt: null } as const;
const named = { id: true, name: true } as const;
const blank = (v: string) => (v.trim() ? v.trim() : null);

/** Active, live children of the given parents at one level, sorted by name. */
const children = (parentIds: string[], level: LocationLevel) =>
  prisma.location.findMany({
    where: { parentId: { in: parentIds }, level, ...live },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    select: { id: true, name: true, parentId: true },
  });

async function liveLocation(id: string, level: LocationLevel) {
  return prisma.location.findFirst({ where: { id, level, ...live }, select: { id: true, parentId: true } });
}

type MasterRow = { id: string; name: string; translations: Prisma.JsonValue };
const masterItem = (v: MasterRow, lang: AppLang) => ({ id: v.id, code: codeOf(v.name), name: nameIn(v, lang) });
const masterRows = (type: string) =>
  prisma.masterValue.findMany({
    where: { type, isActive: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, name: true, translations: true },
  });

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const clean = (s: string) => s.replace(IMAGE_TOKEN, '').trim();

type Lang3 = { en: string; mr?: string; hi?: string };
const legalRow = {
  type: true,
  title: true,
  contentHtml: true,
  version: true,
  updatedAt: true,
  updatedById: true,
} satisfies Prisma.LegalPageSelect;
type LegalRow = Prisma.LegalPageGetPayload<{ select: typeof legalRow }>;

async function updaters(ids: (string | null)[]) {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  if (!wanted.length) return new Map<string, { id: string; name: string }>();
  const users = await prisma.user.findMany({ where: { id: { in: wanted } }, select: { id: true, firstName: true, lastName: true } });
  return new Map(users.map((u) => [u.id, { id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(' ') }]));
}
const adminView = (r: LegalRow) => ({
  type: r.type,
  title: r.title as Lang3,
  contentHtml: r.contentHtml as Lang3,
  version: r.version,
  updatedAt: r.updatedAt,
});

export const commonAppService = {
  /** C1 (public): versions, store links, languages, support contacts and the app's settings. */
  async appConfig(app: AppKind, version: string | undefined) {
    const a = app.toLowerCase();
    const s = <T extends number | boolean | string>(key: string) => getSetting<T>(key);
    const [minRaw, latestRaw, force, android, ios, companyPhone, helpPhone, companyHours, helpHours, extra] = await Promise.all([
      s<string>(`app.${a}.minVersion`),
      s<string>(`app.${a}.latestVersion`),
      s<boolean>(`app.${a}.forceUpdate`),
      s<string>(`app.${a}.androidStoreUrl`),
      s<string>(`app.${a}.iosStoreUrl`),
      s<string>('company.supportPhone'),
      s<string>('support.helplineNumber'),
      s<string>('company.helplineHours'),
      s<string>('support.helplineHours'),
      s<string>('app.extraCountryCodes'),
    ]);
    const minVersion = blank(minRaw) ?? '0.0.0';
    const latestVersion = blank(latestRaw) ?? minVersion;
    const codes = [
      ...new Set([
        '+91',
        ...extra
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean),
      ]),
    ];
    const settings: Record<string, unknown> = {
      otpLength: await s<number>('otp.length'),
      otpResendAfterSec: await s<number>('otp.resendWaitSeconds'),
      gpsAccuracyM: await s<number>('visits.gpsAccuracyMeters'),
      enabledCountryCodes: codes,
    };
    if (app === 'FARMER') {
      const [join, pct, ahead, maxFarms, stateId, minAge, calcMax, voice, voiceMax, deletion, readSec, noSeek] = await Promise.all([
        s<number>('meetingsFarmer.joinWindowMinutes'),
        s<number>('eduFarmer.videoCompletionPercent'),
        s<number>('visits.farmerMaxDaysAhead'),
        s<number>('farms.maxPerFarmer'),
        s<string>('farmer.defaultStateId'),
        s<number>('farmer.minAge'),
        s<number>('calculator.maxQty'),
        s<boolean>('support.voiceNotes'),
        s<number>('support.voiceMaxSeconds'),
        s<boolean>('farmer.accountDeletionEnabled'),
        s<number>('eduFarmer.articleMinReadSeconds'),
        s<boolean>('eduFarmer.disableForwardSeek'),
      ]);
      Object.assign(settings, {
        meetingJoinBeforeMin: join,
        videoCompletionPercent: pct,
        visitRequestMaxDaysAhead: ahead,
        // null = no limit (Settings → farms.maxPerFarmer 0).
        maxFarms: maxFarms > 0 ? maxFarms : null,
        defaultStateId: blank(stateId),
        minFarmerAgeYears: minAge,
        calculatorMaxQty: calcMax,
        ticketVoiceNoteEnabled: voice,
        ticketVoiceMaxSec: voiceMax,
        accountDeletionEnabled: deletion,
        articleMinReadSec: readSec,
        disableForwardSeek: noSeek,
      });
    } else if (app === 'DISTRIBUTOR') {
      const [join, pct, wpm] = await Promise.all([
        s<number>('meetingsDistributor.joinWindowMinutes'),
        s<number>('eduDistributor.completionPercent'),
        s<number>('eduDistributor.readingWpm'),
      ]);
      Object.assign(settings, { meetingJoinBeforeMin: join, videoCompletionPercent: pct, readingWpm: wpm });
    }
    return {
      appType: a,
      minVersion,
      latestVersion,
      forceUpdate: force || semverLt(version, minVersion),
      storeUrl: { android: blank(android), ios: blank(ios) },
      languages: APP_LANGUAGES.map((l) => ({ ...l })),
      supportPhone: blank(companyPhone) ?? blank(helpPhone),
      helplineHours: blank(companyHours) ?? blank(helpHours),
      serverTime: new Date().toISOString(),
      settings,
    };
  },

  // ── Masters (C2–C12) ──────────────────────────────────────────────────────
  countries(lang: AppLang) {
    return COUNTRIES.map((c) => ({ id: c.id, name: c.name[lang] ?? c.name.en, dialCode: c.dialCode }));
  },

  async states(countryId: string) {
    if (countryId !== 'IN') return [];
    const rows = await prisma.location.findMany({
      where: { level: 'STATE', ...live },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: named,
    });
    return rows.map((r) => ({ ...r, countryId: 'IN' }));
  },

  async divisions(stateId: string) {
    if (!(await liveLocation(stateId, 'STATE'))) return [];
    return (await children([stateId], 'DIVISION')).map((d) => ({ id: d.id, name: d.name, stateId }));
  },

  /** Districts directly under the State plus those under its Divisions (a Division is optional in the tree). */
  async districts(q: DistrictsQuery) {
    let stateId = q.stateId;
    let divisionIds: string[];
    if (q.divisionId) {
      const div = await liveLocation(q.divisionId, 'DIVISION');
      if (!div || (q.stateId && div.parentId !== q.stateId)) return [];
      stateId = div.parentId!;
      if (!(await liveLocation(stateId, 'STATE'))) return [];
      divisionIds = [div.id];
    } else {
      if (!(await liveLocation(stateId!, 'STATE'))) return [];
      divisionIds = (await children([stateId!], 'DIVISION')).map((d) => d.id);
    }
    const parents = q.divisionId ? divisionIds : [stateId!, ...divisionIds];
    const rows = await children(parents, 'DISTRICT');
    return rows.map((d) => ({ id: d.id, name: d.name, stateId: stateId!, divisionId: d.parentId === stateId ? null : d.parentId }));
  },

  async talukas(districtId: string) {
    if (!(await liveLocation(districtId, 'DISTRICT'))) return [];
    return (await children([districtId], 'TALUKA')).map((t) => ({ id: t.id, name: t.name, districtId }));
  },

  async villages(q: VillagesQuery) {
    if (!(await liveLocation(q.talukaId, 'TALUKA'))) return paginated([], 0, q.page, q.limit);
    const where: Prisma.LocationWhereInput = {
      parentId: q.talukaId,
      level: 'VILLAGE',
      ...live,
      ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.location.findMany({
        where,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: named,
      }),
      prisma.location.count({ where }),
    ]);
    return paginated(
      rows.map((v) => ({ ...v, talukaId: q.talukaId })),
      total,
      q.page,
      q.limit,
    );
  },

  /** C8: the village and its ancestors by level. */
  async villagePath(villageId: string) {
    const v = await prisma.location.findFirst({ where: { id: villageId, level: 'VILLAGE', ...live }, select: named });
    if (!v) throw new NotFoundError('Village');
    const path = await locationsRepository.ancestors(v.id);
    const at = (level: string) => {
      const p = path.find((x) => x.level === level);
      return p ? { id: p.id, name: p.name } : null;
    };
    return { village: v, taluka: at('TALUKA'), district: at('DISTRICT'), division: at('DIVISION'), state: at('STATE') };
  },

  /** C9: active crops; search matches the English, Marathi or Hindi name. */
  async crops(search: string | undefined, lang: AppLang, baseUrl: string) {
    const rows = await prisma.crop.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        translations: true,
        imageKey: true,
        schedules: { where: { status: 'PUBLISHED' }, select: { id: true }, take: 1 },
      },
    });
    const needle = search?.toLowerCase();
    return rows
      .filter((c) => {
        if (!needle) return true;
        const tr = (c.translations ?? {}) as Record<string, string | undefined>;
        return [c.name, tr.mr, tr.hi].some((n) => n?.toLowerCase().includes(needle));
      })
      .map((c) => {
        const tr = (c.translations ?? {}) as Record<string, string | undefined>;
        return {
          id: c.id,
          name: nameIn(c, lang),
          localName: (lang !== 'en' ? tr[lang] : undefined) || tr.mr || null,
          imageUrl: c.imageKey ? signedDownloadUrl(c.imageKey, baseUrl) : null,
          hasSchedule: c.schedules.length > 0,
        };
      });
  },

  async varieties(cropId: string, lang: AppLang) {
    const crop = await prisma.crop.findFirst({ where: { id: cropId, isActive: true }, select: { id: true } });
    if (!crop) throw new NotFoundError('Crop');
    const rows = await prisma.cropVariety.findMany({
      where: { cropId, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, translations: true },
    });
    return rows.map((v) => ({ id: v.id, name: nameIn(v, lang), cropId }));
  },

  async landUnits(lang: AppLang) {
    return (await masterRows('land_unit')).map((v) => {
      const item = masterItem(v, lang);
      return { ...item, toAcreFactor: LAND_UNIT_FACTORS[item.code] ?? null };
    });
  },

  /** C12: a simple master list by slug. */
  async master(slug: string, q: MastersQuery, caller: AppCaller, lang: AppLang) {
    if (slug === KNOWLEDGE_TOPICS_SLUG) return knowledgeTopics(lang);
    let type = MASTER_SLUGS[slug];
    if (slug === VISIT_PURPOSES_SLUG) {
      const app = q.app ?? (caller.app === 'DISTRIBUTOR' ? 'distributor' : 'officer');
      type = app === 'distributor' ? 'visit_purpose_distributor' : 'visit_purpose_officer';
    }
    if (!type) throw new NotFoundError('Master list');
    return (await masterRows(type)).map((v) => masterItem(v, lang));
  },

  /** C13 */
  reverseGeocode(lat: number, lng: number, lang: AppLang) {
    return geocoder().reverse(lat, lng, lang);
  },

  // ── Files (C14, C15) ──────────────────────────────────────────────────────
  /** C14: the app's purposes only; then the shared presign (which creates the PENDING StoredFile). */
  async presign(access: AccessContext, caller: AppCaller, input: PresignInput, baseUrl: string) {
    const p = PURPOSE_BY_CODE.get(input.purpose)!;
    if (p.serverOnly || !p.roles?.includes(caller.app)) throw new ForbiddenError(`You cannot upload files for ${p.label} from this app`);
    if (p.code === 'TICKET_VOICE' && !(await getSetting<boolean>('support.voiceNotes')))
      throw new ForbiddenError('Voice notes are turned off.');
    const max = await maxBytes(p);
    const mb = String(Math.round((max / 1024 / 1024) * 100) / 100);
    const kind = kindOf(input.fileName, input.mimeType);
    if (!kind || !p.kinds.includes(kind)) {
      const message =
        p.refusal?.replace('{mb}', mb) ?? `Only ${p.kinds.map((k) => k.toUpperCase()).join(', ')} files are allowed for ${p.label}.`;
      throw new ValidationError([{ field: 'mimeType', message }]);
    }
    if (input.sizeBytes > max) {
      const message = `The file must be ${mb} MB or smaller.`;
      throw new AppError(413, 'FILE_TOO_LARGE', message, [{ field: 'sizeBytes', message }]);
    }
    return filesService.presign(access, input, baseUrl);
  },

  /** C15: 404 when the file is missing, still pending or not visible to the caller (existence is never leaked). */
  async fileUrl(access: AccessContext, fileKey: string, baseUrl: string) {
    const f = await filesService.canOpen(access, fileKey);
    if (!f) throw new NotFoundError('File');
    return {
      url: signedDownloadUrl(f.key, baseUrl),
      expiresInSec: DOWNLOAD_URL_TTL_SEC,
      mimeType: f.mimeType,
      fileName: f.originalName,
      sizeBytes: f.sizeBytes,
    };
  },

  // ── Legal (C21) ───────────────────────────────────────────────────────────
  /** C21 (public). 404 for an unknown type or a missing row. */
  async legal(type: string, lang: AppLang) {
    if (type === 'faq') return faqPage(lang);
    if (!(STORED_LEGAL_TYPES as readonly string[]).includes(type)) throw new NotFoundError('Page');
    const row = await prisma.legalPage.findUnique({ where: { type }, select: legalRow });
    if (!row) throw new NotFoundError('Page');
    return {
      type,
      title: inLang(row.title, lang),
      contentHtml: inLang(row.contentHtml, lang),
      version: row.version,
      updatedAt: row.updatedAt,
    };
  },

  /** C21b: admin editing of terms / privacy / about (settings:view / settings:edit). */
  legalAdmin: {
    async list() {
      const rows = await prisma.legalPage.findMany({ select: legalRow });
      const order = (t: string) => STORED_LEGAL_TYPES.indexOf(t as (typeof STORED_LEGAL_TYPES)[number]);
      rows.sort((a, b) => order(a.type) - order(b.type) || a.type.localeCompare(b.type));
      const users = await updaters(rows.map((r) => r.updatedById));
      return rows.map((r) => ({
        type: r.type,
        title: r.title as Lang3,
        version: r.version,
        updatedAt: r.updatedAt,
        updatedBy: (r.updatedById && users.get(r.updatedById)) || null,
      }));
    },

    async get(type: string) {
      const row = await prisma.legalPage.findUnique({ where: { type }, select: legalRow });
      if (!row) throw new NotFoundError('Page');
      return adminView(row);
    },

    async update(access: AccessContext, type: string, input: UpdateLegalPageInput, client: ClientInfo) {
      if (!(STORED_LEGAL_TYPES as readonly string[]).includes(type)) throw new NotFoundError('Page');
      const pick = (v: { en: string; mr?: string; hi?: string }): Lang3 => ({
        en: v.en,
        ...(v.mr ? { mr: v.mr } : {}),
        ...(v.hi ? { hi: v.hi } : {}),
      });
      const data = {
        title: pick(input.title),
        contentHtml: pick(input.contentHtml),
        version: input.version ?? todayIst(),
        updatedById: access.userId,
      };
      const row = await prisma.$transaction(async (tx) => {
        const old = await tx.legalPage.findUnique({ where: { type }, select: legalRow });
        const saved = await tx.legalPage.upsert({ where: { type }, create: { type, ...data }, update: data, select: legalRow });
        await auditService.log(
          {
            actorId: access.userId,
            action: 'LEGAL_PAGE_UPDATED',
            entityType: 'legal_page',
            entityId: type,
            oldValues: old ? { title: old.title, contentHtml: old.contentHtml, version: old.version } : null,
            newValues: {
              title: data.title,
              contentHtml: data.contentHtml,
              version: data.version,
              ...(input.reason ? { reason: input.reason } : {}),
            },
            client,
          },
          tx,
        );
        return saved;
      });
      return adminView(row);
    },
  },
};

/** knowledge-topics: the Knowledge Topic master when it has values (ids work as the content topicId filter), else live tags. */
async function knowledgeTopics(lang: AppLang) {
  const master = await masterRows('knowledge_topic');
  if (master.length) return master.map((v) => masterItem(v, lang));
  const rows = await prisma.contentItem.findMany({
    where: { kind: { in: ['KNOWLEDGE_VIDEO', 'KNOWLEDGE_ARTICLE'] }, isLive: true },
    select: { liveSnapshot: true, tags: true },
  });
  const tags = new Set<string>();
  for (const r of rows) {
    const snap = (r.liveSnapshot ?? {}) as { tags?: unknown };
    const list = Array.isArray(snap.tags) ? (snap.tags as unknown[]) : r.tags;
    for (const t of list) if (typeof t === 'string' && t.trim()) tags.add(t.trim());
  }
  return [...tags].sort((a, b) => a.localeCompare(b)).map((t) => ({ id: t, code: codeOf(t), name: t }));
}

/** C21 faq: built from the live FAQs (same order as the Farmer app Help screen). */
async function faqPage(lang: AppLang) {
  const rows = await prisma.contentItem.findMany({
    where: { kind: 'FAQ', isLive: true },
    orderBy: [{ isPinned: 'desc' }, { sequence: 'asc' }, { publishedAt: 'desc' }, { id: 'asc' }],
    select: { liveSnapshot: true, publishedAt: true },
  });
  const html: string[] = [];
  let latest: Date | null = null;
  for (const r of rows) {
    if (r.publishedAt && (!latest || r.publishedAt > latest)) latest = r.publishedAt;
    const s = (r.liveSnapshot ?? {}) as { title?: unknown; body?: unknown };
    const q = clean(inLang(s.title, lang));
    if (!q) continue;
    const a = esc(clean(inLang(s.body, lang))).replace(/\r?\n/g, '<br>');
    html.push(`<h3>${esc(q)}</h3><p>${a}</p>`);
  }
  const at = latest ?? new Date();
  return { type: 'faq' as LegalType, title: FAQ_TITLE[lang], contentHtml: html.join(''), version: todayIst(at), updatedAt: at };
}
