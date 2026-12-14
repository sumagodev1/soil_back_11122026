import type { LocationLevel } from '@prisma/client';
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
import { ENTITY, ProfileAudit } from '../distributor-verification/profile.shared';
import { assertApproved } from './distributor-app.service';

/**
 * Distributor App API D1.8 (language, works before approval) and D1.9 (territory, approved profiles only).
 * Mounted inside distributorAppRouter (after authenticate + ownProfile): res.locals.distributorId is the caller's own
 * live distributor profile, so both answer only the caller's own data.
 */
export const distributorAccountRouter = Router();

export const distributorLanguageSchema = z.strictObject({
  language: z.enum(APP_LANGUAGES, 'Choose Marathi, Hindi or English.'),
});
export type DistributorLanguageInput = z.infer<typeof distributorLanguageSchema>;

export const NO_AREAS = 'No area has been assigned yet. Please contact SCT Admin.';
const ymd = (d: Date) => d.toISOString().slice(0, 10);

export const distributorAccountService = {
  /**
   * D1.8: the Distributor app language lives in sct_app_accounts (DISTRIBUTOR, registered mobile, user): the A3 / A4
   * `user.language` and the push / notification language read it from there. Unchanged value → no write, no audit.
   */
  async language(userId: string, distributorId: string, input: DistributorLanguageInput, client: ClientInfo) {
    const [d, account] = await Promise.all([
      prisma.distributorProfile.findUniqueOrThrow({ where: { id: distributorId }, select: { mobile: true } }),
      prisma.appAccount.findUnique({ where: { app_userId: { app: 'DISTRIBUTOR', userId } }, select: { mobile: true, language: true } }),
    ]);
    if (account?.language === input.language && account.mobile === d.mobile) return { language: input.language };
    await prisma.$transaction(async (tx) => {
      await upsertAppAccount(tx, 'DISTRIBUTOR', d.mobile, userId, input.language);
      await auditService.log(
        {
          actorId: userId,
          action: ProfileAudit.UPDATED,
          entityType: ENTITY,
          entityId: distributorId,
          oldValues: { language: account?.language ?? null },
          newValues: { language: input.language, via: 'distributor-app' },
          client,
        },
        tx,
      );
    });
    return { language: input.language };
  },

  /**
   * D1.9: the caller's assigned areas (read-only) with their Division / District / Block (an area of that level names
   * itself), sorted by Division, District, Block, name. No boundaries are stored: boundaryAvailable is always false.
   */
  async territory(distributorId: string) {
    const d = await prisma.distributorProfile.findUniqueOrThrow({
      where: { id: distributorId },
      select: {
        tier: { select: { areaLevel: true } },
        areas: { select: { assignedFrom: true, location: { select: { id: true, name: true, level: true } } } },
      },
    });
    const ids = d.areas.map((a) => a.location.id);
    const chain = new Map<string, Partial<Record<LocationLevel, string>>>();
    if (ids.length) {
      const rows = await prisma.$queryRaw<{ start: string; level: LocationLevel; name: string }[]>`
        WITH RECURSIVE up AS (
          SELECT id AS start, id, parent_id, level, name FROM sct_locations WHERE id = ANY(${ids}::uuid[])
          UNION ALL
          SELECT up.start, l.id, l.parent_id, l.level, l.name FROM sct_locations l JOIN up ON l.id = up.parent_id
        )
        SELECT start::text AS start, level::text AS level, name FROM up`;
      for (const r of rows) chain.set(r.start, { ...chain.get(r.start), [r.level]: r.name });
    }
    const areas = d.areas
      .map((a) => {
        const c = chain.get(a.location.id) ?? {};
        return {
          areaId: a.location.id,
          name: a.location.name,
          level: a.location.level,
          state: c.STATE ?? null,
          division: c.DIVISION ?? null,
          district: c.DISTRICT ?? null,
          block: c.TALUKA ?? null,
          assignedFrom: ymd(a.assignedFrom),
          boundaryAvailable: false,
        };
      })
      .sort((x, y) => {
        for (const k of ['division', 'district', 'block', 'name'] as const) {
          const n = (x[k] ?? '').localeCompare(y[k] ?? '');
          if (n) return n;
        }
        return 0;
      });
    return { areaLevel: d.tier.areaLevel, areas };
  },
};

const me = (res: Response) => String(res.locals.distributorId);

distributorAccountRouter.put('/profile/language', validate({ body: distributorLanguageSchema }), async (req: Request, res: Response) => {
  const data = await distributorAccountService.language(
    requireAccess(req).userId,
    me(res),
    req.body as DistributorLanguageInput,
    getClientInfo(req),
  );
  sendSuccess(res, data, { message: 'Language changed.' });
});

distributorAccountRouter.get('/territory', async (_req: Request, res: Response) => {
  assertApproved(res.locals.verificationStatus);
  const data = await distributorAccountService.territory(me(res));
  sendSuccess(res, data, data.areas.length ? {} : { message: NO_AREAS });
});
