import { Prisma, type FarmerVideo } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import type { ClientInfo } from '../../utils/requestContext';
import { ENTITY, FarmerAudit, findLive, people, personOf, type Person } from './farmers.shared';
import type { AddVideoInput, EditVideoInput } from './farmers.validator';
import { fetchYouTubeTitle, type YouTubeLink } from './farmers.youtube';

/**
 * My Videos (Admin Panel §6.1): YouTube links an admin adds for one farmer, shown in that farmer's app.
 * Soft deleted; changes are audited on the farmer (entityType farmer) so they appear in its timeline.
 */
export const MAX_VIDEOS = 50;
const DUPLICATE = 'This video is already in the farmer’s list';

function toDto(v: FarmerVideo, users: Map<string, Person>) {
  return {
    id: v.id,
    url: v.url,
    videoId: v.videoId,
    title: v.title,
    thumbnailUrl: v.thumbnailUrl,
    addedBy: personOf(users, v.addedById),
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
}
const one = async (v: FarmerVideo) => toDto(v, await people([v.addedById]));

const TOO_MANY = () =>
  new ValidationError([{ field: 'body.url', message: `A farmer can have up to ${MAX_VIDEOS} videos. Remove one first.` }]);

async function assertNotListed(farmerId: string, videoId: string, exceptId?: string, db: Prisma.TransactionClient = prisma) {
  const dup = await db.farmerVideo.findFirst({
    where: { farmerId, videoId, deletedAt: null, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true },
  });
  if (dup) throw new ConflictError(DUPLICATE);
}

/**
 * Serialises video changes of one farmer: locks the farmer row (FOR UPDATE) for the rest of the transaction,
 * so the limit and duplicate checks that follow see every video another request committed meanwhile.
 * (Not lockFarmer: an edit of the farmer at the same time is no reason to refuse a video.)
 */
async function lockForVideos(tx: Prisma.TransactionClient, farmerId: string) {
  const rows = await tx.$queryRaw<{ deleted: boolean }[]>`
    SELECT deleted_at IS NOT NULL AS deleted FROM sct_farmer_profiles WHERE id = ${farmerId}::uuid FOR UPDATE`;
  if (!rows.length || rows[0]!.deleted) throw new NotFoundError('Farmer');
}

/** The partial unique index answers a race between two adds of the same video. */
function uniqueRace(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ConflictError(DUPLICATE);
  throw err;
}

async function findVideo(farmerId: string, videoId: string) {
  const v = await prisma.farmerVideo.findUnique({ where: { id: videoId } });
  if (!v || v.farmerId !== farmerId || v.deletedAt) throw new NotFoundError('Video');
  return v;
}

export const farmerVideosService = {
  /** Checks a link and reads its title, before it is added. */
  async preview(link: YouTubeLink) {
    return { videoId: link.videoId, url: link.url, title: await fetchYouTubeTitle(link.url), thumbnailUrl: link.thumbnailUrl };
  },

  async list(access: AccessContext, farmerId: string) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:view', f.createdById);
    const rows = await prisma.farmerVideo.findMany({
      where: { farmerId, deletedAt: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const users = await people(rows.map((r) => r.addedById));
    return rows.map((r) => toDto(r, users));
  },

  async add(access: AccessContext, farmerId: string, input: AddVideoInput, client: ClientInfo) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:edit', f.createdById);
    // Fast checks before the (slow) title lookup; both are repeated under the farmer lock below.
    if ((await prisma.farmerVideo.count({ where: { farmerId, deletedAt: null } })) >= MAX_VIDEOS) throw TOO_MANY();
    const link = input.url;
    await assertNotListed(farmerId, link.videoId);
    const title = input.title ?? (await fetchYouTubeTitle(link.url)) ?? `YouTube video ${link.videoId}`;
    const v = await prisma
      .$transaction(async (tx) => {
        await lockForVideos(tx, farmerId);
        if ((await tx.farmerVideo.count({ where: { farmerId, deletedAt: null } })) >= MAX_VIDEOS) throw TOO_MANY();
        await assertNotListed(farmerId, link.videoId, undefined, tx);
        const row = await tx.farmerVideo.create({
          data: {
            farmerId,
            url: link.url,
            videoId: link.videoId,
            title,
            thumbnailUrl: link.thumbnailUrl,
            addedById: access.userId,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: FarmerAudit.VIDEO_ADDED,
            entityType: ENTITY,
            entityId: farmerId,
            newValues: { id: row.id, videoId: row.videoId, url: row.url, title: row.title },
            client,
          },
          tx,
        );
        return row;
      })
      .catch(uniqueRace);
    return one(v);
  },

  async update(access: AccessContext, farmerId: string, id: string, input: EditVideoInput, client: ClientInfo) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:edit', f.createdById);
    const v = await findVideo(farmerId, id);
    const data: Partial<Pick<FarmerVideo, 'url' | 'videoId' | 'thumbnailUrl' | 'title'>> = {};
    if (input.url && input.url.videoId !== v.videoId) {
      await assertNotListed(farmerId, input.url.videoId, id);
      Object.assign(data, { url: input.url.url, videoId: input.url.videoId, thumbnailUrl: input.url.thumbnailUrl });
      // A new video without a new title takes its own title.
      if (input.title === undefined) data.title = (await fetchYouTubeTitle(input.url.url)) ?? `YouTube video ${input.url.videoId}`;
    }
    if (input.title !== undefined) data.title = input.title;
    const change = diff(v as unknown as Record<string, unknown>, data);
    if (!change.changed) return one(v);
    const saved = await prisma
      .$transaction(async (tx) => {
        await lockForVideos(tx, farmerId);
        const live = await tx.farmerVideo.findUnique({ where: { id }, select: { deletedAt: true } });
        if (!live || live.deletedAt) throw new NotFoundError('Video');
        if (data.videoId) await assertNotListed(farmerId, data.videoId, id, tx);
        const row = await tx.farmerVideo.update({ where: { id }, data: { ...data, updatedById: access.userId } });
        await auditService.log(
          {
            actorId: access.userId,
            action: FarmerAudit.VIDEO_UPDATED,
            entityType: ENTITY,
            entityId: farmerId,
            oldValues: { id, videoId: v.videoId, ...change.oldValues },
            newValues: { id, videoId: row.videoId, ...change.newValues },
            client,
          },
          tx,
        );
        return row;
      })
      .catch(uniqueRace);
    return one(saved);
  },

  async remove(access: AccessContext, farmerId: string, id: string, client: ClientInfo) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:edit', f.createdById);
    const v = await findVideo(farmerId, id);
    await prisma.$transaction(async (tx) => {
      await tx.farmerVideo.update({ where: { id }, data: { deletedAt: new Date(), deletedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.VIDEO_REMOVED,
          entityType: ENTITY,
          entityId: farmerId,
          oldValues: { id, videoId: v.videoId, url: v.url, title: v.title },
          client,
        },
        tx,
      );
    });
  },
};
