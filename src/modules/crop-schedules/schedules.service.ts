import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService, registerFileAccess } from '../files/files.service';
import { applyPublishedSchedule } from '../schedules/schedules.engine';
import { ScheduleAudit as PlantationAudit } from '../schedules/schedules.shared';
import type { ActivityInput } from './schedules.validator';

/**
 * Crop-wise Schedule Master (Admin Panel §7.5). A crop has versions: one DRAFT being edited and one PUBLISHED
 * in use; publishing a newer version supersedes the older one. A published version is never edited: editing
 * starts a new draft copied from it. Only Super Admin creates, edits and publishes.
 */
const ENTITY = 'crop_schedule';
export const ScheduleAudit = {
  DRAFT_CREATED: 'CROP_SCHEDULE_DRAFT_CREATED',
  ACTIVITY_SAVED: 'CROP_SCHEDULE_ACTIVITY_SAVED',
  ACTIVITY_REMOVED: 'CROP_SCHEDULE_ACTIVITY_REMOVED',
  PUBLISHED: 'CROP_SCHEDULE_PUBLISHED',
  DRAFT_DISCARDED: 'CROP_SCHEDULE_DRAFT_DISCARDED',
} as const;

registerFileAccess(ENTITY, async () => true);

function assertSuperAdmin(access: AccessContext) {
  if (!access.isSuperAdmin) throw new ForbiddenError('Only Super Admin can create, edit or publish crop schedules');
}

const include = {
  crop: { select: { id: true, name: true, isActive: true, translations: true } },
  activities: { orderBy: [{ dayOffset: 'asc' }, { sortOrder: 'asc' }] },
} satisfies Prisma.CropScheduleInclude;

async function findSchedule(id: string) {
  const s = await prisma.cropSchedule.findUnique({ where: { id }, include });
  if (!s) throw new NotFoundError('Crop schedule');
  return s;
}
async function findDraft(access: AccessContext, id: string) {
  assertSuperAdmin(access);
  const s = await findSchedule(id);
  if (s.status !== 'DRAFT') throw new BadRequestError('Only a draft can be changed. Start a new version to edit a published schedule.');
  return s;
}

/** Field keys come from the English label: "Quantity (L)" → quantity_l. */
function withKeys(fields: ActivityInput['formFields']) {
  const used = new Set<string>();
  return fields.map((f) => {
    const base =
      f.label.en
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '') || 'field';
    let key = base;
    for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
    used.add(key);
    return { key, ...f, ...(f.type === 'DROPDOWN' ? {} : { options: undefined }) };
  });
}

async function assertProducts(ids: string[]) {
  if (!ids.length) return;
  const found = await prisma.product.count({ where: { id: { in: ids } } });
  if (found !== new Set(ids).size) throw new BadRequestError('A linked product was not found');
}

async function productNames(ids: string[]) {
  const rows = ids.length
    ? await prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true } })
    : [];
  return new Map(rows.map((r) => [r.id, r]));
}

async function dto(id: string) {
  const s = await findSchedule(id);
  const products = await productNames([...new Set(s.activities.flatMap((a) => a.productIds))]);
  const users = await prisma.user.findMany({
    where: { id: { in: [s.createdById, s.publishedById].filter((x): x is string => !!x) } },
    select: { id: true, firstName: true, lastName: true },
  });
  const name = (uid: string | null) => {
    const u = users.find((x) => x.id === uid);
    return u ? [u.firstName, u.lastName].filter(Boolean).join(' ') : null;
  };
  return {
    ...s,
    createdBy: name(s.createdById),
    publishedBy: name(s.publishedById),
    durationDays: s.activities.reduce((m, a) => Math.max(m, a.dayOffset + a.completionWindow), 0),
    activities: s.activities.map((a) => ({ ...a, products: a.productIds.map((p) => products.get(p)).filter(Boolean) })),
  };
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

export const schedulesService = {
  /** Every crop with its published and draft version, so crops without a schedule stand out. */
  async overview() {
    const crops = await prisma.crop.findMany({
      orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        isActive: true,
        schedules: {
          where: { status: { in: ['DRAFT', 'PUBLISHED'] } },
          select: { id: true, version: true, status: true, publishedAt: true, updatedAt: true, _count: { select: { activities: true } } },
        },
      },
    });
    return crops.map(({ schedules, ...c }) => {
      const pick = (st: string) => {
        const s = schedules.find((x) => x.status === st);
        return s
          ? { id: s.id, version: s.version, activityCount: s._count.activities, publishedAt: s.publishedAt, updatedAt: s.updatedAt }
          : null;
      };
      return { ...c, published: pick('PUBLISHED'), draft: pick('DRAFT') };
    });
  },

  async versions(cropId: string) {
    const rows = await prisma.cropSchedule.findMany({
      where: { cropId },
      orderBy: { version: 'desc' },
      select: {
        id: true,
        version: true,
        status: true,
        applyToExisting: true,
        publishedAt: true,
        createdAt: true,
        notes: true,
        _count: { select: { activities: true } },
      },
    });
    return rows.map(({ _count, ...r }) => ({ ...r, activityCount: _count.activities }));
  },

  get: dto,

  /** New draft: version 1, or the next version copied from the published one. */
  async createDraft(access: AccessContext, cropId: string, notes: string | undefined, client: ClientInfo) {
    assertSuperAdmin(access);
    const crop = await prisma.crop.findUnique({ where: { id: cropId } });
    if (!crop) throw new NotFoundError('Crop');
    if (!crop.isActive) throw new BadRequestError(`Crop ${crop.name} is inactive`);
    const existing = await prisma.cropSchedule.findFirst({ where: { cropId, status: 'DRAFT' } });
    if (existing) throw new ConflictError(`${crop.name} already has a draft (version ${existing.version}). Continue editing it.`);
    const published = await prisma.cropSchedule.findFirst({ where: { cropId, status: 'PUBLISHED' }, include: { activities: true } });
    const last = await prisma.cropSchedule.aggregate({ where: { cropId }, _max: { version: true } });
    const id = await prisma.$transaction(async (tx) => {
      const s = await tx.cropSchedule.create({
        data: {
          cropId,
          version: (last._max.version ?? 0) + 1,
          notes: notes ?? null,
          basedOnId: published?.id ?? null,
          createdById: access.userId,
          activities: {
            create: (published?.activities ?? []).map((a) => ({
              title: a.title as Prisma.InputJsonValue,
              instructions: a.instructions as Prisma.InputJsonValue,
              dayOffset: a.dayOffset,
              completionWindow: a.completionWindow,
              formFields: a.formFields as Prisma.InputJsonValue,
              photoRequired: a.photoRequired,
              attachmentKey: a.attachmentKey,
              productIds: a.productIds,
              sortOrder: a.sortOrder,
              // Versions are matched by the first version's activity id (schedule engine, applyToExisting).
              originId: a.originId ?? a.id,
            })),
          },
        },
      });
      await log(
        access,
        ScheduleAudit.DRAFT_CREATED,
        s.id,
        { newValues: { crop: crop.name, version: s.version, copiedFrom: published?.version ?? null } },
        client,
        tx,
      );
      return s.id;
    });
    return dto(id);
  },

  async saveActivity(
    access: AccessContext,
    scheduleId: string,
    activityId: string | null,
    input: Partial<ActivityInput>,
    client: ClientInfo,
  ) {
    const s = await findDraft(access, scheduleId);
    const a = activityId ? s.activities.find((x) => x.id === activityId) : null;
    if (activityId && !a) throw new NotFoundError('Activity');
    if (input.productIds) await assertProducts(input.productIds);
    const data = {
      ...input,
      ...(input.formFields ? { formFields: withKeys(input.formFields) as Prisma.InputJsonValue } : {}),
    } as Prisma.ScheduleActivityUncheckedUpdateInput;
    await prisma.$transaction(async (tx) => {
      const saved = a
        ? await tx.scheduleActivity.update({ where: { id: a.id }, data })
        : await tx.scheduleActivity.create({
            data: { ...(data as Prisma.ScheduleActivityUncheckedCreateInput), scheduleId, sortOrder: s.activities.length },
          });
      if (input.attachmentKey && input.attachmentKey !== a?.attachmentKey)
        await filesService.attach(access, [input.attachmentKey], ['SCHEDULE_ATTACHMENT'], { type: ENTITY, id: scheduleId }, tx);
      await log(
        access,
        ScheduleAudit.ACTIVITY_SAVED,
        scheduleId,
        {
          ...(a ? { oldValues: { title: (a.title as { en: string }).en, dayOffset: a.dayOffset } } : {}),
          newValues: { activityId: saved.id, title: (saved.title as { en: string }).en, dayOffset: saved.dayOffset },
        },
        client,
        tx,
      );
    });
    return dto(scheduleId);
  },

  async removeActivity(access: AccessContext, scheduleId: string, activityId: string, client: ClientInfo) {
    const s = await findDraft(access, scheduleId);
    const a = s.activities.find((x) => x.id === activityId);
    if (!a) throw new NotFoundError('Activity');
    await prisma.$transaction(async (tx) => {
      await tx.scheduleActivity.delete({ where: { id: activityId } });
      await log(
        access,
        ScheduleAudit.ACTIVITY_REMOVED,
        scheduleId,
        { oldValues: { title: (a.title as { en: string }).en, dayOffset: a.dayOffset } },
        client,
        tx,
      );
    });
    return dto(scheduleId);
  },

  /**
   * Publishes the draft; the older published version becomes SUPERSEDED. `applyToExisting` (required when
   * there is an older version) decides whether plantations on older versions move to this one. The publish
   * holds the crop row (FOR UPDATE), so a plantation registered at the same time either gets this version or is
   * seen by the apply step. After the commit the schedule engine gives this version to the crop's plantations
   * still waiting for a schedule, and moves the older ones when applyToExisting is true, in batches of its own
   * transactions (audited as PLANTATION_SCHEDULE_APPLIED; a failed batch is finished by the jobs tick).
   */
  async publish(access: AccessContext, id: string, applyToExisting: boolean | undefined, client: ClientInfo) {
    const s = await findDraft(access, id);
    if (!s.crop.isActive) throw new BadRequestError(`Crop ${s.crop.name} is inactive`);
    if (!s.activities.length) throw new BadRequestError('Add at least one activity before publishing');
    const old = await prisma.cropSchedule.findFirst({ where: { cropId: s.cropId, status: 'PUBLISHED' } });
    if (old && applyToExisting === undefined)
      throw new BadRequestError(`Choose whether plantations on version ${old.version} move to this version (applyToExisting)`);
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM sct_crops WHERE id = ${s.cropId}::uuid FOR UPDATE`;
        const cur = await tx.cropSchedule.findUnique({ where: { id }, select: { status: true } });
        if (cur?.status !== 'DRAFT') throw new ConflictError('This draft was published or discarded meanwhile. Reload the schedule.');
        const published = await tx.cropSchedule.findFirst({ where: { cropId: s.cropId, status: 'PUBLISHED' }, select: { id: true } });
        if ((published?.id ?? null) !== (old?.id ?? null))
          throw new ConflictError('Another version of this crop was published meanwhile. Reload the schedule.');
        if (old) await tx.cropSchedule.update({ where: { id: old.id }, data: { status: 'SUPERSEDED' } });
        await tx.cropSchedule.update({
          where: { id },
          data: {
            status: 'PUBLISHED',
            publishedAt: new Date(),
            publishedById: access.userId,
            applyToExisting: old ? applyToExisting! : null,
          },
        });
        await log(
          access,
          ScheduleAudit.PUBLISHED,
          id,
          {
            newValues: {
              crop: s.crop.name,
              version: s.version,
              activities: s.activities.length,
              supersedes: old?.version ?? null,
              applyToExisting: old ? applyToExisting : null,
            },
          },
          client,
          tx,
        );
      },
      { timeout: 60_000 },
    );
    const applied = await applyPublishedSchedule(id, access.userId);
    if (applied.attached || applied.moved || applied.incomplete)
      await log(
        access,
        PlantationAudit.PLANTATION_SCHEDULE_APPLIED,
        id,
        { newValues: { crop: s.crop.name, version: s.version, ...applied } },
        client,
        prisma,
      );
    return dto(id);
  },

  async discardDraft(access: AccessContext, id: string, client: ClientInfo) {
    const s = await findDraft(access, id);
    await prisma.$transaction(async (tx) => {
      await tx.cropSchedule.delete({ where: { id } });
      await log(access, ScheduleAudit.DRAFT_DISCARDED, id, { oldValues: { crop: s.crop.name, version: s.version } }, client, tx);
    });
  },
};
