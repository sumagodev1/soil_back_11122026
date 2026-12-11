import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { rankingExportQuery, rankingQuery, type RankingExportQuery, type RankingQuery } from './farmer-usage.validator';
import { rankingService } from './ranking.service';

/**
 * Step 19 admin APIs, mounted at /api/v1/farmer-ranking (farmer_ranking:*; OWN scope = farmers the caller created).
 * The Usage tab is GET /farmers/:id/usage (farmers.routes.ts); the app sessions are on /farmer.
 */
export const farmerRankingRouter = Router();
farmerRankingRouter.use(authenticate);
farmerRankingRouter.get('/', authorize('farmer_ranking:list'), validate({ query: rankingQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await rankingService.list(requireAccess(req), req.validatedQuery as RankingQuery);
  sendSuccess(res, items, { meta });
});
farmerRankingRouter.get(
  '/export',
  authorize('farmer_ranking:export'),
  validate({ query: rankingExportQuery }),
  async (req: Request, res: Response) => {
    await rankingService.export(requireAccess(req), req.validatedQuery as RankingExportQuery, res);
  },
);
