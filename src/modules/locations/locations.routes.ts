import express, { Router, type Request, type Response } from 'express';
import { addVillagePath, buildTemplate, commitImport, previewImport } from './locations.import';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { locationsService } from './locations.service';
import {
  createLocationPathSchema,
  createLocationSchema,
  listLocationsQuery,
  locationOptionsQuery,
  locationStatusSchema,
  updateLocationSchema,
  type ListLocationsQuery,
  type LocationOptionsQuery,
} from './locations.validator';

/** Mounted at /api/v1/locations. SCT location master, protected by the RBAC permissions locations:*. */
export const locationsRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

const controller = {
  async list(req: Request, res: Response) {
    const { items, meta } = await locationsService.list(requireAccess(req), req.validatedQuery as ListLocationsQuery);
    sendSuccess(res, items, { meta });
  },
  async options(req: Request, res: Response) {
    sendSuccess(res, await locationsService.options(req.validatedQuery as LocationOptionsQuery));
  },
  async get(req: Request, res: Response) {
    sendSuccess(res, await locationsService.get(requireAccess(req), id(req)));
  },
  async create(req: Request, res: Response) {
    sendSuccess(res, await locationsService.create(requireAccess(req), req.body, getClientInfo(req)), {
      statusCode: 201,
      message: 'Location created',
    });
  },
  async update(req: Request, res: Response) {
    sendSuccess(res, await locationsService.update(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Location updated',
    });
  },
  async setStatus(req: Request, res: Response) {
    const result = await locationsService.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req));
    sendSuccess(res, result, { message: result.isActive ? 'Location activated' : 'Location deactivated' });
  },
  async remove(req: Request, res: Response) {
    await locationsService.remove(requireAccess(req), id(req), getClientInfo(req));
    sendSuccess(res, null, { message: 'Location deleted' });
  },
  async restore(req: Request, res: Response) {
    sendSuccess(res, await locationsService.restore(requireAccess(req), id(req), getClientInfo(req)), { message: 'Location restored' });
  },
};

locationsRouter.use(authenticate);
locationsRouter.get('/', authorize('locations:list'), validate({ query: listLocationsQuery }), controller.list);
locationsRouter.get('/options', authorize('locations:list'), validate({ query: locationOptionsQuery }), controller.options);
// Excel import (Admin Panel §4.3). The file is sent as the raw request body (.xlsx or .csv), 5 MB at most.
const upload = express.raw({ type: () => true, limit: '5mb' });
const fileOf = (req: Request) => (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
locationsRouter.get('/import/template', authorize('locations:create'), async (_req: Request, res: Response) => {
  res
    .status(200)
    .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .attachment('sct-locations-template.xlsx')
    .send(await buildTemplate());
});
locationsRouter.post('/import/preview', authorize('locations:create', 'locations:edit'), upload, async (req: Request, res: Response) => {
  sendSuccess(res, await previewImport(fileOf(req)));
});
locationsRouter.post('/import/commit', authorize('locations:create', 'locations:edit'), upload, async (req: Request, res: Response) => {
  const result = await commitImport(requireAccess(req), fileOf(req), getClientInfo(req));
  sendSuccess(res, result, { message: `Imported ${result.summary.valid} row(s)` });
});
// One Village with its whole path by names (same rules as one import row); missing levels are created.
locationsRouter.post(
  '/path',
  authorize('locations:create'),
  validate({ body: createLocationPathSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await addVillagePath(requireAccess(req), req.body, getClientInfo(req)), { statusCode: 201, message: 'Village added' });
  },
);
locationsRouter.get('/:id', authorize('locations:view'), byId, controller.get);
locationsRouter.post('/', authorize('locations:create'), validate({ body: createLocationSchema }), controller.create);
locationsRouter.put('/:id', authorize('locations:edit'), byId, validate({ body: updateLocationSchema }), controller.update);
locationsRouter.patch('/:id/status', authorize('locations:edit'), byId, validate({ body: locationStatusSchema }), controller.setStatus);
locationsRouter.delete('/:id', authorize('locations:delete'), byId, controller.remove);
locationsRouter.post('/:id/restore', authorize('locations:delete'), byId, controller.restore);
