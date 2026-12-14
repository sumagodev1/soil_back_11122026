import { Router, type NextFunction, type Request, type Response } from 'express';
import { validate } from '../../middleware/validate';
import { requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { langOf } from '../common-app/common-app.shared';
import { idempotentSubmit } from '../farmer-app/farm-extra.idempotency';
import { apiBase } from '../files/uploads.routes';
import { distributorDashboardService } from './distributor-app.dashboard';
import { distributorFarmersService } from './distributor-app.farmers';
import { addFarmerSchema, checkFarmerMobileSchema, farmerIdParam, type AddFarmerInput } from './distributor-app.farmers.validator';
import { assertApproved } from './distributor-app.service';

/**
 * Dashboard (D3.1) and Farmer Management D4.2–D4.4 of the Distributor app. Mounted inside distributorAppRouter
 * (/api/v1/distributor) after its authenticate + own-profile guard, so res.locals.distributorId is the caller's own
 * profile. Approved profiles only (403 PROFILE_NOT_APPROVED), per route so other routes are not affected.
 * D4.1 GET /farmers stays in distributor-app.routes.ts (commerce).
 */
export const distributorFarmersRouter = Router();

function approved(_req: Request, res: Response, next: NextFunction) {
  assertApproved(res.locals.verificationStatus);
  next();
}
const me = (res: Response) => String(res.locals.distributorId);

distributorFarmersRouter.get('/dashboard', approved, async (req: Request, res: Response) => {
  sendSuccess(res, await distributorDashboardService.get(requireAccess(req), me(res), apiBase(req)));
});
distributorFarmersRouter.post(
  '/farmers/check-mobile',
  approved,
  validate({ body: checkFarmerMobileSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorFarmersService.checkMobile(me(res), (req.body as { mobile: string }).mobile));
  },
);
distributorFarmersRouter.get('/farmers/:farmerId', approved, validate({ params: farmerIdParam }), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorFarmersService.get(me(res), String(req.params.farmerId), langOf(req)));
});
// 🔒 Idempotency-Key (optional): same key + same body replays the first answer; another body → 409 DUPLICATE_SUBMISSION.
distributorFarmersRouter.post(
  '/farmers',
  approved,
  async (req: Request, res: Response, next: NextFunction) => {
    if (!(await idempotentSubmit(req, res, 'POST /distributor/farmers'))) next();
  },
  validate({ body: addFarmerSchema }),
  async (req: Request, res: Response) => {
    const r = await distributorFarmersService.create(requireAccess(req), me(res), req.body as AddFarmerInput, getClientInfo(req));
    sendSuccess(
      res,
      r.data,
      r.created ? { statusCode: 201, message: 'Farmer added' } : { message: 'This farmer is already linked to you' },
    );
  },
);
