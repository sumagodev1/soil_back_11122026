import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { sctDashboardService as sct } from './dashboard.sct';
import {
  distributorDashboardQuery,
  farmerDashboardQuery,
  officerDashboardQuery,
  type DistributorDashboardQuery,
  type FarmerDashboardQuery,
  type OfficerDashboardQuery,
} from './dashboard.sct.validator';
import { dashboardService as s } from './dashboard.service';
import { loginActivityQuery, recentActivityQuery, statsQuery } from './dashboard.validator';

/** Mounted at /api/v1/dashboard */
export const dashboardRouter = Router();

dashboardRouter.use(authenticate);

dashboardRouter.get('/stats', authorize('dashboard:view'), validate({ query: statsQuery }), async (req: Request, res: Response) => {
  const q = req.validatedQuery as { tz: string };
  sendSuccess(res, await s.stats(q.tz));
});

dashboardRouter.get(
  '/login-activity',
  authorize('dashboard:view'),
  validate({ query: loginActivityQuery }),
  async (req: Request, res: Response) => {
    const q = req.validatedQuery as { days: number; tz: string };
    sendSuccess(res, await s.loginActivity(q.days, q.tz));
  },
);

// Shows who did what, so it also requires audit_logs:list (the UI hides the widget otherwise).
dashboardRouter.get(
  '/recent-activity',
  authorize('dashboard:view', 'audit_logs:list'),
  validate({ query: recentActivityQuery }),
  async (req: Request, res: Response) => {
    const q = req.validatedQuery as { limit: number };
    sendSuccess(res, await s.recentActivity(requireAccess(req), q.limit));
  },
);

// ── Step 20: SCT dashboard views (each widget also needs its section's list permission; null otherwise) ──
dashboardRouter.get(
  '/farmers',
  authorize('dashboard:view'),
  validate({ query: farmerDashboardQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await sct.farmers(requireAccess(req), req.validatedQuery as FarmerDashboardQuery));
  },
);

dashboardRouter.get(
  '/distributors',
  authorize('dashboard:view'),
  validate({ query: distributorDashboardQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await sct.distributors(requireAccess(req), req.validatedQuery as DistributorDashboardQuery));
  },
);

dashboardRouter.get(
  '/officers',
  authorize('dashboard:view'),
  validate({ query: officerDashboardQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await sct.officers(requireAccess(req), req.validatedQuery as OfficerDashboardQuery));
  },
);
