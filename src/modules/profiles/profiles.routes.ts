import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../database/prisma';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import type { ProfileKind } from './profiles.shared';

/** `userIds=<uuid>,<uuid>,...`: 1–100 distinct RBAC user ids. */
export const userLinksQuery = z.object({
  userIds: z
    .string()
    .trim()
    .max(4000)
    .transform((v) => [
      ...new Set(
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(z.uuid('Invalid user id')).min(1, 'Give at least one user id').max(100, 'At most 100 user ids')),
});

export interface ProfileUserLink {
  userId: string;
  kind: ProfileKind;
  id: string;
  code: string;
  name: string;
}

const personName = (p: { firstName: string; lastName: string | null }) => [p.firstName, p.lastName].filter(Boolean).join(' ');

/** Live Officer, Distributor and Farmer profiles linked to these RBAC users (read only). */
async function userLinks(userIds: string[]): Promise<ProfileUserLink[]> {
  const where = { userId: { in: userIds }, deletedAt: null };
  const [officers, distributors, farmers] = await Promise.all([
    prisma.officerProfile.findMany({
      where,
      select: { id: true, code: true, userId: true, firstName: true, lastName: true },
      orderBy: { code: 'asc' },
    }),
    prisma.distributorProfile.findMany({
      where,
      select: { id: true, code: true, userId: true, businessName: true },
      orderBy: { code: 'asc' },
    }),
    prisma.farmerProfile.findMany({
      where,
      select: { id: true, code: true, userId: true, firstName: true, lastName: true },
      orderBy: { code: 'asc' },
    }),
  ]);
  return [
    ...officers.map((p) => ({ userId: p.userId!, kind: 'officer' as const, id: p.id, code: p.code, name: personName(p) })),
    ...distributors.map((p) => ({ userId: p.userId!, kind: 'distributor' as const, id: p.id, code: p.code, name: p.businessName })),
    ...farmers.map((p) => ({ userId: p.userId!, kind: 'farmer' as const, id: p.id, code: p.code, name: personName(p) })),
  ];
}

/**
 * Mounted at /api/v1/profiles. Cross-kind lookups for the Access Control → Users page: which profile (if any) each
 * RBAC user is linked to. Reads profiles only; protected by users:list like the Users list it decorates.
 */
export const profilesRouter = Router();

profilesRouter.use(authenticate);
profilesRouter.get('/user-links', authorize('users:list'), validate({ query: userLinksQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await userLinks((req.validatedQuery as z.infer<typeof userLinksQuery>).userIds));
});
