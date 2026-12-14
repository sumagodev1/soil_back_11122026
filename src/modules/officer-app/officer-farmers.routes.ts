import { Router, type Request, type Response } from 'express';
import { validate } from '../../middleware/validate';
import { requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { langOf } from '../common-app/common-app.shared';
import { officerFarmersService } from './officer-farmers.service';
import {
  officerActivityRemarkSchema,
  officerFarmerActivityParam,
  officerFarmerParam,
  officerFarmerScheduleQuery,
  officerFarmerUpdateSchema,
  type OfficerFarmerScheduleQuery,
  type OfficerFarmerUpdateInput,
} from './officer-farmers.validator';

/**
 * Officer App farmer record O4.2–O4.6. Mounted inside officerAppRouter (/api/v1/officer) after its authenticate +
 * own-officer guard, so res.locals.officerId is the caller's own live ACTIVE officer profile. O4.1 GET /farmers stays
 * in officer-app.routes.ts. None of these is 🔒 in the Officer App API.
 */
export const officerFarmersRouter = Router();

const me = (res: Response) => String(res.locals.officerId);
const farmerId = (req: Request) => String(req.params.farmerId);
const byFarmer = validate({ params: officerFarmerParam });

officerFarmersRouter.get('/farmers/:farmerId', byFarmer, async (req: Request, res: Response) => {
  sendSuccess(res, await officerFarmersService.get(me(res), farmerId(req), langOf(req)));
});
officerFarmersRouter.get(
  '/farmers/:farmerId/schedule',
  validate({ params: officerFarmerParam, query: officerFarmerScheduleQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await officerFarmersService.schedule(
      me(res),
      farmerId(req),
      req.validatedQuery as OfficerFarmerScheduleQuery,
      langOf(req),
    );
    sendSuccess(res, items, { meta });
  },
);
officerFarmersRouter.post(
  '/farmers/:farmerId/schedule/activities/:activityId/remarks',
  validate({ params: officerFarmerActivityParam, body: officerActivityRemarkSchema }),
  async (req: Request, res: Response) => {
    const r = await officerFarmersService.addRemark(
      requireAccess(req),
      me(res),
      farmerId(req),
      String(req.params.activityId),
      (req.body as { remarks: string }).remarks,
      getClientInfo(req),
    );
    sendSuccess(res, r, { statusCode: 201, message: 'Remark saved.' });
  },
);
officerFarmersRouter.get('/farmers/:farmerId/editable-fields', byFarmer, async (req: Request, res: Response) => {
  sendSuccess(res, await officerFarmersService.editableFields(me(res), farmerId(req)));
});
officerFarmersRouter.patch(
  '/farmers/:farmerId',
  validate({ params: officerFarmerParam, body: officerFarmerUpdateSchema }),
  async (req: Request, res: Response) => {
    const r = await officerFarmersService.update(
      requireAccess(req),
      me(res),
      farmerId(req),
      req.body as OfficerFarmerUpdateInput,
      getClientInfo(req),
    );
    sendSuccess(res, r, { message: 'Farmer details updated.' });
  },
);
