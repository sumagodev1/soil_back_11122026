import { Router, type NextFunction, type Request, type Response } from 'express';
import { validate } from '../../middleware/validate';
import { requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { idempotentSubmit } from '../farmer-app/farm-extra.idempotency';
import { assertApproved } from './distributor-app.service';
import { distributorNetworkService } from './distributor-app.network';
import {
  addSubordinateSchema,
  networkCardParams,
  networkQuery,
  type AddSubordinateInput,
  type NetworkQuery,
} from './distributor-app.network.validator';

/**
 * My Network & Subordinates (Distributor App D2.1–D2.4). Mounted inside distributorAppRouter (/api/v1/distributor),
 * after its authenticate + own-profile guard, so res.locals.distributorId is the caller's own profile. Approved
 * profiles only (403 PROFILE_NOT_APPROVED), applied per route so other routers mounted after this one are not affected.
 */
export const distributorNetworkRouter = Router();

function approved(_req: Request, res: Response, next: NextFunction) {
  assertApproved(res.locals.verificationStatus);
  next();
}
const me = (res: Response) => String(res.locals.distributorId);

distributorNetworkRouter.get('/network', approved, validate({ query: networkQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorNetworkService.network(me(res), req.validatedQuery as NetworkQuery));
});
// Before /network/:distributorId.
distributorNetworkRouter.get('/network/child-roles', approved, async (_req: Request, res: Response) => {
  sendSuccess(res, await distributorNetworkService.childRoles(me(res)));
});
distributorNetworkRouter.get(
  '/network/:distributorId',
  approved,
  validate({ params: networkCardParams }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorNetworkService.card(me(res), String(req.params.distributorId)));
  },
);
// 🔒 Idempotency-Key (optional, §1.10): same key + same body replays the first answer; another body → 409 DUPLICATE_SUBMISSION.
distributorNetworkRouter.post(
  '/network/subordinates',
  approved,
  async (req: Request, res: Response, next: NextFunction) => {
    if (!(await idempotentSubmit(req, res, 'POST /distributor/network/subordinates'))) next();
  },
  validate({ body: addSubordinateSchema }),
  async (req: Request, res: Response) => {
    const r = await distributorNetworkService.addSubordinate(
      requireAccess(req),
      me(res),
      req.body as AddSubordinateInput,
      getClientInfo(req),
    );
    sendSuccess(res, r.data, { statusCode: 201, message: r.message });
  },
);
