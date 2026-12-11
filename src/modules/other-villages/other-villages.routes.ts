import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, authorizeAny, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { otherVillagesService } from './other-villages.service';
import {
  addOtherVillageSchema,
  createOtherVillageSchema,
  listOtherVillagesQuery,
  mapOtherVillageSchema,
  rejectOtherVillageSchema,
  type ListOtherVillagesQuery,
} from './other-villages.validator';

/**
 * Mounted at /api/v1/other-villages. Villages typed as "Other" (missing from the list), reviewed by an
 * Admin: map to an existing village, add it as a new village, or reject. Uses the locations:* permissions.
 */
export const otherVillagesRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

otherVillagesRouter.use(authenticate);
otherVillagesRouter.get(
  '/',
  authorize('locations:list'),
  validate({ query: listOtherVillagesQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await otherVillagesService.list(req.validatedQuery as ListOtherVillagesQuery));
  },
);
// Staff adding a farmer whose village is missing (later also the Farmer App at registration).
otherVillagesRouter.post(
  '/',
  authorizeAny('farmers:create', 'locations:create'),
  validate({ body: createOtherVillageSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await otherVillagesService.create(requireAccess(req), req.body, getClientInfo(req)), {
      statusCode: 201,
      message: 'Village sent for review',
    });
  },
);
otherVillagesRouter.post(
  '/:id/map',
  authorize('locations:edit'),
  byId,
  validate({ body: mapOtherVillageSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await otherVillagesService.map(requireAccess(req), id(req), req.body.villageId, getClientInfo(req)), {
      message: 'Mapped to the existing village',
    });
  },
);
// Adding also needs locations:create (checked in the service).
otherVillagesRouter.post(
  '/:id/add',
  authorize('locations:edit'),
  byId,
  validate({ body: addOtherVillageSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await otherVillagesService.add(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Village added',
    });
  },
);
otherVillagesRouter.post(
  '/:id/reject',
  authorize('locations:edit'),
  byId,
  validate({ body: rejectOtherVillageSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await otherVillagesService.reject(requireAccess(req), id(req), req.body.reason, getClientInfo(req)), {
      message: 'Request rejected',
    });
  },
);
