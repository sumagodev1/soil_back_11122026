import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { farmVisitsService } from './farm-visits.service';
import {
  farmerRequestsExportQuery,
  farmerRequestsQuery,
  farmVisitsExportQuery,
  farmVisitsQuery,
  seniorRequestsExportQuery,
  seniorRequestsQuery,
  type FarmerRequestsExportQuery,
  type FarmerRequestsQuery,
  type FarmVisitsExportQuery,
  type FarmVisitsQuery,
  type SeniorRequestsExportQuery,
  type SeniorRequestsQuery,
} from './farm-visits.validator';

/**
 * Step 18b admin APIs (view-only, farm_visits:*): /api/v1/farm-visits (Distributor farm visits),
 * /api/v1/farmer-visit-requests and /api/v1/distributor-visit-requests. Fixed sub-paths come before /:id.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

export const farmVisitsRouter = Router();
farmVisitsRouter.use(authenticate);
farmVisitsRouter.get('/options', authorize('farm_visits:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await farmVisitsService.options());
});
farmVisitsRouter.get('/counts', authorize('farm_visits:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await farmVisitsService.counts(requireAccess(req)));
});
farmVisitsRouter.get('/', authorize('farm_visits:list'), validate({ query: farmVisitsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await farmVisitsService.list(requireAccess(req), req.validatedQuery as FarmVisitsQuery);
  sendSuccess(res, items, { meta });
});
farmVisitsRouter.get(
  '/export',
  authorize('farm_visits:export'),
  validate({ query: farmVisitsExportQuery }),
  async (req: Request, res: Response) => {
    await farmVisitsService.export(requireAccess(req), req.validatedQuery as FarmVisitsExportQuery, res);
  },
);
farmVisitsRouter.get('/:id', authorize('farm_visits:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmVisitsService.get(requireAccess(req), id(req)));
});

export const farmerVisitRequestsRouter = Router();
farmerVisitRequestsRouter.use(authenticate);
farmerVisitRequestsRouter.get(
  '/',
  authorize('farm_visits:list'),
  validate({ query: farmerRequestsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await farmVisitsService.requests(requireAccess(req), req.validatedQuery as FarmerRequestsQuery);
    sendSuccess(res, items, { meta });
  },
);
farmerVisitRequestsRouter.get(
  '/export',
  authorize('farm_visits:export'),
  validate({ query: farmerRequestsExportQuery }),
  async (req: Request, res: Response) => {
    await farmVisitsService.exportRequests(requireAccess(req), req.validatedQuery as FarmerRequestsExportQuery, res);
  },
);
farmerVisitRequestsRouter.get('/:id', authorize('farm_visits:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmVisitsService.request(requireAccess(req), id(req)));
});

export const distributorVisitRequestsRouter = Router();
distributorVisitRequestsRouter.use(authenticate);
distributorVisitRequestsRouter.get(
  '/',
  authorize('farm_visits:list'),
  validate({ query: seniorRequestsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await farmVisitsService.seniorRequests(requireAccess(req), req.validatedQuery as SeniorRequestsQuery);
    sendSuccess(res, items, { meta });
  },
);
distributorVisitRequestsRouter.get(
  '/export',
  authorize('farm_visits:export'),
  validate({ query: seniorRequestsExportQuery }),
  async (req: Request, res: Response) => {
    await farmVisitsService.exportSeniorRequests(requireAccess(req), req.validatedQuery as SeniorRequestsExportQuery, res);
  },
);
distributorVisitRequestsRouter.get('/:id', authorize('farm_visits:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmVisitsService.seniorRequest(requireAccess(req), id(req)));
});
