import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { officerMappingService } from './officer-distributor-map.service';
import {
  distributorIdParam,
  mappingHistoryQuery,
  mappingListQuery,
  saveMappingSchema,
  type MappingHistoryQuery,
  type MappingListQuery,
  type SaveMappingInput,
} from './officer-distributor-map.validator';

/**
 * Step 18a admin APIs, mounted at /api/v1/officer-distributor-map (officer_distributor_map:list / edit; OWN scope =
 * distributors the caller created).
 */
export const officerDistributorMapRouter = Router();
officerDistributorMapRouter.use(authenticate);
officerDistributorMapRouter.get('/officers', authorize('officer_distributor_map:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await officerMappingService.officers(requireAccess(req)));
});
officerDistributorMapRouter.get(
  '/',
  authorize('officer_distributor_map:list'),
  validate({ query: mappingListQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await officerMappingService.list(requireAccess(req), req.validatedQuery as MappingListQuery);
    sendSuccess(res, items, { meta });
  },
);
officerDistributorMapRouter.get(
  '/history',
  authorize('officer_distributor_map:list'),
  validate({ query: mappingHistoryQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await officerMappingService.history(requireAccess(req), req.validatedQuery as MappingHistoryQuery);
    sendSuccess(res, items, { meta });
  },
);
officerDistributorMapRouter.post(
  '/',
  authorize('officer_distributor_map:edit'),
  validate({ body: saveMappingSchema }),
  async (req: Request, res: Response) => {
    const r = await officerMappingService.save(requireAccess(req), req.body as SaveMappingInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Mappings saved' });
  },
);
officerDistributorMapRouter.delete(
  '/:distributorId',
  authorize('officer_distributor_map:edit'),
  validate({ params: distributorIdParam }),
  async (req: Request, res: Response) => {
    const r = await officerMappingService.remove(requireAccess(req), String(req.params.distributorId), getClientInfo(req));
    sendSuccess(res, r, { message: 'Mapping removed' });
  },
);
