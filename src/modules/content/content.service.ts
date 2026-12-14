import type { ContentItem, ContentKind, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService, registerFileAccess } from '../files/files.service';
import { resolveAudience } from '../notifications/notifications.audience';
import type { Audience } from '../notifications/notifications.validator';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import { bodyImageKeys, KIND_BY_KIND, TECH_LIMITS, wordCount, type KindInfo } from './content.catalog';
import type { ContentInput, ListContentQuery, WorkflowInput } from './content.validator';

/**
 * Content engine for every section (Admin Panel §7.1–7.4). The row is the working copy; publishing stores
 * a snapshot as a new version, which is what the apps read. Workflow: Draft → In Review → Published →
 * Archived. Editing a published item makes a new draft while the live version stays in the apps.
 */
export const ENTITY = 'content';
export const ContentAudit = {
  CREATED: 'CONTENT_CREATED',
  UPDATED: 'CONTENT_UPDATED',
  SUBMITTED: 'CONTENT_SUBMITTED_FOR_REVIEW',
  RETURNED: 'CONTENT_RETURNED_TO_DRAFT',
  PUBLISHED: 'CONTENT_PUBLISHED',
  ARCHIVED: 'CONTENT_ARCHIVED',
  RESTORED: 'CONTENT_RESTORED',
  REORDERED: 'CONTENT_REORDERED',
} as const;

registerFileAccess(ENTITY, async () => true);

/** The fields a version snapshot keeps. */
const FIELDS = [
  'title',
  'body',
  'videoKey',
  'durationSec',
  'thumbnailKey',
  'imageKeys',
  'isMandatory',
  'minReadSeconds',
  'readMinutes',
  'language',
  'audience',
  'dueDate',
  'tags',
  'cropIds',
  'productIds',
  'relatedIds',
  'isPinned',
  'section',
  'cropId',
  'categoryId',
  'stageId',
  'linkScreen',
  'linkParams',
  'startDate',
  'endDate',
] as const satisfies readonly (keyof ContentItem)[];

type Lang = { en?: string; mr?: string; hi?: string };
type Input = Partial<Record<(typeof FIELDS)[number] | 'sequence', unknown>>;
type Snapshot = Partial<Record<(typeof FIELDS)[number], unknown>>;

/** What the apps show now: the live version's snapshot, or null. */
export function liveOf(i: Pick<ContentItem, 'isLive' | 'liveSnapshot'>): Snapshot | null {
  return i.isLive && i.liveSnapshot ? (i.liveSnapshot as Snapshot) : null;
}

const toDate = (d: unknown) => (typeof d === 'string' ? new Date(`${d}T00:00:00Z`) : null);
const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** Input → columns. Every field of the kind is set (a PUT replaces the working copy). */
function toData(input: ContentInput): Prisma.ContentItemUncheckedUpdateInput {
  const i = input as Input;
  const data: Record<string, unknown> = {};
  for (const f of FIELDS) {
    if (!(f in i)) continue;
    data[f] = f === 'dueDate' || f === 'startDate' || f === 'endDate' ? toDate(i[f]) : i[f];
  }
  return data as Prisma.ContentItemUncheckedUpdateInput;
}

/** File keys of an item, by upload purpose. */
function fileKeys(i: Input): Record<string, string[]> {
  const str = (v: unknown) => (typeof v === 'string' ? [v] : []);
  return {
    CONTENT_VIDEO: str(i.videoKey),
    CONTENT_THUMBNAIL: str(i.thumbnailKey),
    CONTENT_IMAGE: bodyImageKeys((i.body ?? {}) as Record<string, string>),
    BANNER_IMAGE: Object.values((i.imageKeys ?? {}) as Record<string, string>).filter(Boolean),
  };
}

/** Attaches files this item does not hold yet (kept files stay attached for the older versions). */
async function attachNew(access: AccessContext, id: string, i: Input, tx: Prisma.TransactionClient) {
  for (const [purpose, keys] of Object.entries(fileKeys(i))) {
    if (!keys.length) continue;
    const held = await tx.storedFile.findMany({ where: { key: { in: keys }, refType: ENTITY, refId: id }, select: { key: true } });
    const fresh = keys.filter((k) => !held.some((h) => h.key === k));
    await filesService.attach(access, fresh, [purpose], { type: ENTITY, id }, tx);
  }
}

async function assertIds(model: 'crop' | 'product', ids: string[], label: string) {
  if (!ids.length) return;
  const n =
    model === 'crop' ? await prisma.crop.count({ where: { id: { in: ids } } }) : await prisma.product.count({ where: { id: { in: ids } } });
  if (n !== ids.length) throw new BadRequestError(`A ${label} was not found`);
}

/** Records the input points at must exist. */
async function assertReferences(kind: ContentKind, i: Input, selfId?: string, publishing = false) {
  await assertIds('crop', (i.cropIds as string[] | undefined) ?? [], 'crop');
  await assertIds('product', (i.productIds as string[] | undefined) ?? [], 'linked product');
  if (kind === 'CROP_GUIDANCE') {
    const crop = await prisma.crop.findUnique({ where: { id: i.cropId as string }, include: { stages: true } });
    if (!crop) throw new BadRequestError('Crop not found');
    if (!crop.isActive) throw new BadRequestError(`Crop ${crop.name} is inactive`);
    const cat = await prisma.masterValue.findUnique({ where: { id: i.categoryId as string } });
    if (!cat || cat.type !== 'guidance_category') throw new BadRequestError('Choose a Crop Guidance Category from the master list');
    if (!cat.isActive) throw new BadRequestError(`Category ${cat.name} is inactive`);
    if (i.stageId && !crop.stages.some((s) => s.id === i.stageId)) throw new BadRequestError(`The stage is not a stage of ${crop.name}`);
    const related = (i.relatedIds as string[]) ?? [];
    if (selfId && related.includes(selfId)) throw new BadRequestError('An item cannot be related to itself');
    if (
      related.length &&
      (await prisma.contentItem.count({ where: { id: { in: related }, status: { not: 'ARCHIVED' } } })) !== related.length
    )
      throw new BadRequestError('A related content item was not found or is archived');
  }
  if (kind === 'BANNER') {
    const p = (i.linkParams ?? {}) as Record<string, string>;
    const uuid = /^[0-9a-f-]{36}$/i;
    for (const k of ['productId', 'cropId', 'contentId'] as const)
      if (p[k] && !uuid.test(p[k])) throw new BadRequestError(`Link: ${k} is not valid`);
    if (i.linkScreen === 'PRODUCT_DETAILS' && !(await prisma.product.findFirst({ where: { id: p.productId, isActive: true } })))
      throw new BadRequestError('Link: the product was not found or is inactive');
    if (i.linkScreen === 'CROP_GUIDANCE' && !(await prisma.crop.findFirst({ where: { id: p.cropId, isActive: true } })))
      throw new BadRequestError('Link: the crop was not found or is inactive');
    if (i.linkScreen === 'KNOWLEDGE_VIDEO' || i.linkScreen === 'KNOWLEDGE_ARTICLE') {
      const target = await prisma.contentItem.findUnique({ where: { id: p.contentId } });
      const what = i.linkScreen === 'KNOWLEDGE_VIDEO' ? 'video' : 'article';
      if (!target || target.kind !== i.linkScreen || target.status === 'ARCHIVED')
        throw new BadRequestError(`Link: the ${what} was not found or is archived`);
      if (publishing && !target.isLive) throw new BadRequestError(`Link: publish the ${what} first, so farmers can open it`);
    }
  }
  if (kind === 'DIST_VIDEO' || kind === 'DIST_ARTICLE') {
    const a = i.audience as Audience;
    if (a.mode === 'SELECTED') {
      const live = await prisma.distributorProfile.count({ where: { id: { in: a.profileIds }, deletedAt: null } });
      const gone = new Set(a.profileIds).size - live;
      if (gone > 0) throw new BadRequestError(`${gone} selected distributor(s) were removed. Take them out of the audience.`);
    }
    if (a.mode === 'FILTERED') {
      if (!a.locationIds.length && !a.tierIds.length) throw new BadRequestError('Choose at least one role or area, or "All distributors"');
      if (a.tierIds.length && (await prisma.tier.count({ where: { id: { in: a.tierIds } } })) !== new Set(a.tierIds).size)
        throw new BadRequestError('A distributor role was not found');
      if (a.locationIds.length && (await prisma.location.count({ where: { id: { in: a.locationIds } } })) !== new Set(a.locationIds).size)
        throw new BadRequestError('An area was not found');
    }
  }
}

/** Words of an article in its own language (distributor content has one), else English. */
function articleWords(i: Pick<ContentItem, 'body' | 'language'>) {
  const body = i.body as Lang;
  return wordCount((i.language && body[i.language as keyof Lang]) || body.en);
}

async function minReadDefault(i: Pick<ContentItem, 'kind' | 'body' | 'language'>) {
  if (i.kind === 'FARMER_ARTICLE') return getSetting<number>('eduFarmer.articleMinReadSeconds');
  if (i.kind === 'DIST_ARTICLE') {
    const wpm = await getSetting<number>('eduDistributor.readingWpm');
    return Math.ceil((articleWords(i) / wpm) * 60);
  }
  return null;
}

/** Live banner state from the live dates (a draft's new dates do not count until published). */
function bannerState(i: ContentItem, today = todayIst()) {
  const live = liveOf(i);
  if (i.kind !== 'BANNER' || !live) return null;
  const start = live.startDate as string;
  const end = live.endDate as string | null;
  return start > today ? 'SCHEDULED' : end && end < today ? 'ENDED' : 'RUNNING';
}

async function dto(i: ContentItem) {
  const { liveSnapshot: _live, ...rest } = i;
  const liveDue = liveOf(i)?.dueDate as string | null | undefined;
  return {
    ...rest,
    kindSlug: KIND_BY_KIND.get(i.kind)!.slug,
    dueDate: ymd(i.dueDate),
    startDate: ymd(i.startDate),
    endDate: ymd(i.endDate),
    bannerState: bannerState(i),
    /** The live version's due date has passed. */
    isOverdue: !!liveDue && liveDue < todayIst(),
    wordCount: articleWords(i),
    effectiveMinReadSeconds: i.minReadSeconds ?? (await minReadDefault(i)),
  };
}

async function findItem(info: KindInfo, id: string) {
  const i = await prisma.contentItem.findUnique({ where: { id } });
  if (!i || i.kind !== info.kind) throw new NotFoundError(info.label);
  return i;
}

function snapshot(i: ContentItem) {
  const s: Record<string, unknown> = {};
  for (const f of FIELDS) s[f] = f === 'dueDate' || f === 'startDate' || f === 'endDate' ? ymd(i[f] as Date | null) : i[f];
  return s as Prisma.InputJsonObject;
}

function log(
  access: AccessContext,
  action: string,
  id: string,
  values: { oldValues?: object; newValues?: object },
  client: ClientInfo,
  tx: Prisma.TransactionClient,
) {
  return auditService.log(
    { actorId: access.userId, action, entityType: ENTITY, entityId: id, ...values, client } as Parameters<typeof auditService.log>[0],
    tx,
  );
}

function can(access: AccessContext, info: KindInfo, action: 'edit' | 'approve') {
  if (!access.can(`${info.module}:${action}`))
    throw new ForbiddenError(
      action === 'approve' ? `Missing permission: ${info.module}:approve (publish)` : `Missing permission: ${info.module}:edit`,
    );
}

const en = (t: unknown) => (t as Lang).en ?? '';

/** Ids whose title or body contains the text in any language. */
async function searchIds(kind: ContentKind, search: string) {
  const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM sct_content_items WHERE kind = ${kind}::content_kind AND (
      title->>'en' ILIKE ${like} OR title->>'mr' ILIKE ${like} OR title->>'hi' ILIKE ${like} OR ${search.toLowerCase()} = ANY(tags))`;
  return rows.map((r) => r.id);
}

/** Technology: 1 overview, 4 pillars, 3 principles live, counted by their live section (what the app shows). */
async function assertTechLimit(i: ContentItem, db: Prisma.TransactionClient) {
  if (db !== prisma) await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('sct_content_technology'))`;
  const limit = TECH_LIMITS[i.section!]!;
  const live = await db.contentItem.findMany({
    where: { kind: 'TECHNOLOGY', isLive: true, id: { not: i.id } },
    select: { isLive: true, liveSnapshot: true },
  });
  if (live.filter((x) => liveOf(x)?.section === i.section).length >= limit)
    throw new BadRequestError(`Only ${limit} ${i.section!.toLowerCase()} card${limit > 1 ? 's' : ''} can be live. Archive one first.`);
}

export const contentService = {
  async list(info: KindInfo, q: ListContentQuery) {
    const where: Prisma.ContentItemWhereInput = {
      kind: info.kind,
      ...(q.status ? { status: q.status } : {}),
      ...(q.live ? { isLive: q.live === 'true' } : {}),
      ...(q.cropId ? { OR: [{ cropId: q.cropId }, { cropIds: { has: q.cropId } }] } : {}),
      ...(q.section ? { section: q.section } : {}),
      ...(q.tag ? { tags: { has: q.tag } } : {}),
      ...(q.search ? { id: { in: await searchIds(info.kind, q.search) } } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.contentItem.findMany({
        where,
        // The app order (sequence) keeps pinned items on top; any other sort is a plain column sort.
        orderBy: [
          ...(q.sortBy === 'sequence' ? [{ isPinned: 'desc' as const }] : []),
          { [q.sortBy]: q.sortOrder },
          { createdAt: 'desc' },
          { id: 'desc' },
        ],
        ...paging(q.page, q.limit),
      }),
      prisma.contentItem.count({ where }),
    ]);
    return paginated(await Promise.all(rows.map(dto)), total, q.page, q.limit);
  },

  async get(info: KindInfo, id: string) {
    const i = await findItem(info, id);
    const versions = await prisma.contentVersion.findMany({
      where: { contentId: id },
      orderBy: { version: 'desc' },
      select: { version: true, requireRedo: true, publishedAt: true, publishedById: true },
    });
    const users = await prisma.user.findMany({
      where: { id: { in: [...versions.map((v) => v.publishedById), i.createdById, i.updatedById].filter((x): x is string => !!x) } },
      select: { id: true, firstName: true, lastName: true },
    });
    const name = (uid: string | null) => {
      const u = users.find((x) => x.id === uid);
      return u ? [u.firstName, u.lastName].filter(Boolean).join(' ') : null;
    };
    const a = i.audience as Audience | null;
    const audience = a ? await resolveAudience('DISTRIBUTOR', a) : null;
    const audienceLabels = a
      ? {
          locations:
            a.mode === 'FILTERED'
              ? await prisma.location.findMany({
                  where: { id: { in: a.locationIds } },
                  select: { id: true, name: true, code: true, level: true },
                })
              : [],
          profiles:
            a.mode === 'SELECTED'
              ? (
                  await prisma.distributorProfile.findMany({
                    where: { id: { in: a.profileIds } },
                    select: { id: true, businessName: true, code: true, deletedAt: true },
                  })
                ).map((d) => ({ id: d.id, label: `${d.businessName} · ${d.code}`, removed: !!d.deletedAt }))
              : [],
        }
      : null;
    return {
      ...(await dto(i)),
      createdBy: name(i.createdById),
      updatedBy: name(i.updatedById),
      versions: versions.map(({ publishedById, ...v }) => ({ ...v, publishedBy: name(publishedById) })),
      audienceCount: audience ? { matched: audience.matched, reachable: audience.reachable } : null,
      audienceLabels,
    };
  },

  async version(info: KindInfo, id: string, version: number) {
    await findItem(info, id);
    const v = await prisma.contentVersion.findUnique({ where: { contentId_version: { contentId: id, version } } });
    if (!v) throw new NotFoundError('Version');
    return v;
  },

  async create(access: AccessContext, info: KindInfo, input: ContentInput, client: ClientInfo) {
    await assertReferences(info.kind, input as Input);
    const id = await prisma.$transaction(async (tx) => {
      const last = await tx.contentItem.aggregate({ where: { kind: info.kind }, _max: { sequence: true } });
      const i = await tx.contentItem.create({
        data: {
          ...(toData(input) as Prisma.ContentItemUncheckedCreateInput),
          sequence: ((input as Input).sequence as number | undefined) ?? (last._max.sequence ?? 0) + 1,
          kind: info.kind,
          createdById: access.userId,
          updatedById: access.userId,
        },
      });
      await attachNew(access, i.id, input as Input, tx);
      await log(access, ContentAudit.CREATED, i.id, { newValues: { kind: info.kind, title: en(i.title) } }, client, tx);
      return i.id;
    });
    return this.get(info, id);
  },

  /** Replaces the working copy. A published or in-review item goes back to Draft; the live version stays in the apps. */
  async update(access: AccessContext, info: KindInfo, id: string, input: ContentInput, client: ClientInfo) {
    const i = await findItem(info, id);
    if (i.status === 'ARCHIVED') throw new BadRequestError('This item is archived. Restore it before editing.');
    await assertReferences(info.kind, input as Input, id);
    const before = snapshot(i);
    await prisma.$transaction(async (tx) => {
      const u = await tx.contentItem.update({
        where: { id },
        data: { ...toData(input), status: 'DRAFT', hasChanges: true, reviewNote: null, updatedById: access.userId },
      });
      await attachNew(access, id, input as Input, tx);
      const after = snapshot(u);
      const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]));
      await log(
        access,
        ContentAudit.UPDATED,
        id,
        {
          oldValues: { status: i.status, ...Object.fromEntries(changed.map((k) => [k, before[k]])) },
          newValues: { status: 'DRAFT', ...Object.fromEntries(changed.map((k) => [k, after[k]])) },
        },
        client,
        tx,
      );
    });
    return this.get(info, id);
  },

  /**
   * One workflow step. The row is locked for the whole step, so an edit saved at the same moment is either
   * included (and snapshotted) or the step is refused; `expectedUpdatedAt` refuses a step taken on a copy
   * that changed since the user looked at it (e.g. edited after review).
   */
  async workflow(access: AccessContext, info: KindInfo, id: string, w: WorkflowInput, client: ClientInfo) {
    const action = w.action === 'unpublish' ? 'archive' : w.action;
    can(access, info, action === 'submit_review' ? 'edit' : 'approve');
    const pre = await findItem(info, id);
    if (w.expectedUpdatedAt && pre.updatedAt.getTime() !== new Date(w.expectedUpdatedAt).getTime())
      throw new ConflictError('This item changed since you opened it. Reload it and check the changes first.');
    // Checks that read other rows run before the transaction (on the copy read here); the transaction then
    // refuses the step if the item changed in between.
    let minRead: number | null = null;
    if (action === 'publish' && pre.status !== 'ARCHIVED') {
      await this.assertPublishable(info, pre);
      if (info.media === 'ARTICLE' && info.app) minRead = pre.minReadSeconds ?? (await minReadDefault(pre));
    }
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_content_items WHERE id = ${id}::uuid FOR UPDATE`;
      const i = (await tx.contentItem.findUnique({ where: { id } }))!;
      if (i.updatedAt.getTime() !== pre.updatedAt.getTime())
        throw new ConflictError('This item changed while the action ran. Reload it and try again.');
      const go = async (data: Prisma.ContentItemUncheckedUpdateInput, auditAction: string, extra: object = {}) => {
        await tx.contentItem.update({ where: { id }, data: { ...data, updatedById: access.userId } });
        await log(access, auditAction, id, { oldValues: { status: i.status }, newValues: { status: data.status, ...extra } }, client, tx);
      };

      if (action === 'submit_review') {
        if (i.status !== 'DRAFT') throw new BadRequestError('Only a draft can be sent for review');
        await go({ status: 'IN_REVIEW', reviewNote: w.note ?? null }, ContentAudit.SUBMITTED, { note: w.note ?? null });
      } else if (action === 'return_draft') {
        if (i.status !== 'IN_REVIEW') throw new BadRequestError('Only an item in review can be returned');
        await go({ status: 'DRAFT', reviewNote: w.note! }, ContentAudit.RETURNED, { note: w.note });
      } else if (action === 'archive') {
        if (i.status === 'ARCHIVED') throw new BadRequestError('Already archived');
        await go({ status: 'ARCHIVED', isLive: false, archivedAt: new Date() }, ContentAudit.ARCHIVED, { note: w.note ?? null });
      } else if (action === 'restore') {
        if (i.status !== 'ARCHIVED') throw new BadRequestError('Only an archived item can be restored');
        await go({ status: 'DRAFT', hasChanges: true, archivedAt: null }, ContentAudit.RESTORED);
      } else {
        if (i.status === 'ARCHIVED') throw new BadRequestError('Restore the item before publishing it');
        if (i.status === 'PUBLISHED' && !i.hasChanges) throw new BadRequestError('This version is already published');
        if (info.app && i.liveVersion !== null && w.requireRedo === undefined)
          throw new BadRequestError(
            info.app === 'FARMER'
              ? 'Choose whether farmers must watch / read this again (requireRedo)'
              : 'Choose whether to keep completions or reassign it to distributors (requireRedo)',
          );
        if (info.kind === 'TECHNOLOGY') await assertTechLimit(i, tx);
        const snap = snapshot(i) as Record<string, unknown>;
        // The minimum reading time in force at publishing is kept with the version (later setting changes do not rewrite it).
        if (minRead !== null) snap.minReadSeconds = minRead;
        const last = await tx.contentVersion.aggregate({ where: { contentId: id }, _max: { version: true } });
        const version = (last._max.version ?? 0) + 1;
        const redo = !!info.app && (i.requiredVersion === null || !!w.requireRedo);
        await tx.contentVersion.create({
          data: {
            contentId: id,
            version,
            snapshot: snap as Prisma.InputJsonObject,
            requireRedo: !!w.requireRedo,
            publishedById: access.userId,
          },
        });
        await tx.contentItem.update({
          where: { id },
          data: {
            status: 'PUBLISHED',
            isLive: true,
            liveVersion: version,
            liveSnapshot: snap as Prisma.InputJsonObject,
            hasChanges: false,
            reviewNote: null,
            publishedAt: new Date(),
            archivedAt: null,
            updatedById: access.userId,
            ...(redo ? { requiredVersion: version } : {}),
          },
        });
        await log(
          access,
          ContentAudit.PUBLISHED,
          id,
          {
            oldValues: { status: i.status, liveVersion: i.liveVersion },
            newValues: { status: 'PUBLISHED', version, replacing: i.isLive, requireRedo: info.app ? !!w.requireRedo : null },
          },
          client,
          tx,
        );
      }
    });
    return this.get(info, id);
  },

  /** Rules that depend on other content or on today (the technology limit is checked again under a lock when publishing). */
  async assertPublishable(info: KindInfo, i: ContentItem) {
    await assertReferences(info.kind, snapshot(i) as Input, i.id, true);
    if (info.kind === 'TECHNOLOGY') await assertTechLimit(i, prisma);
    if (info.kind === 'BANNER' && i.endDate && ymd(i.endDate)! < todayIst()) throw new BadRequestError('The banner end date has passed');
  },

  /**
   * Sets the order of the whole kind. Order is not versioned: it changes the live list at once, so it needs
   * the approve (publish) permission (checked by the route).
   */
  async reorder(access: AccessContext, info: KindInfo, ids: string[], client: ClientInfo) {
    if (new Set(ids).size !== ids.length) throw new BadRequestError('An item is listed twice');
    const all = await prisma.contentItem.findMany({
      where: { kind: info.kind },
      select: { id: true },
      orderBy: [{ sequence: 'asc' }, { createdAt: 'asc' }],
    });
    if (ids.some((x) => !all.some((a) => a.id === x))) throw new BadRequestError(`Every item must be a ${info.label.toLowerCase()}`);
    // Items not listed keep their relative order after the listed ones.
    const order = [...ids, ...all.map((a) => a.id).filter((x) => !ids.includes(x))];
    await prisma.$transaction(async (tx) => {
      for (const [n, x] of order.entries()) await tx.contentItem.update({ where: { id: x }, data: { sequence: n + 1 } });
      await log(access, ContentAudit.REORDERED, ids[0]!, { newValues: { kind: info.kind, order: ids } }, client, tx);
    });
    return { ids: order };
  },

  /** Moves one item up or down one place in the kind's order (renumbering the kind). */
  async move(access: AccessContext, info: KindInfo, id: string, direction: 'up' | 'down', client: ClientInfo) {
    await findItem(info, id);
    const all = (
      await prisma.contentItem.findMany({
        where: { kind: info.kind },
        select: { id: true },
        orderBy: [{ sequence: 'asc' }, { createdAt: 'asc' }],
      })
    ).map((a) => a.id);
    const at = all.indexOf(id);
    const to = direction === 'up' ? at - 1 : at + 1;
    if (to < 0 || to >= all.length) return { ids: all };
    [all[at], all[to]] = [all[to]!, all[at]!];
    return this.reorder(access, info, all, client);
  },
};
