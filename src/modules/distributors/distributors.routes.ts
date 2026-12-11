import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { profileController, searchOnlyQuery } from '../profiles/profiles.controller';
import { linkUserSchema } from '../profiles/profiles.shared';
import { verificationService } from '../distributor-verification/distributor-verification.service';
import { adminCorrectionSchema } from '../distributor-verification/profile.shared';
import { areasService, hierarchyService } from './distributors.hierarchy';
import { distributorsService } from './distributors.service';
import {
  accountStatusSchema,
  addAreasSchema,
  areaParams,
  changeParentPreviewSchema,
  changeParentSchema,
  createDistributorSchema,
  eligibleParentsQuery,
  hierarchyHistoryQuery,
  listDistributorsQuery,
  loginPermissionSchema,
  mapQuery,
  removeAreaSchema,
  updateDistributorSchema,
  type HierarchyHistoryQuery,
} from './distributors.validator';

/** Mounted at /api/v1/distributors. SCT Distributor accounts, hierarchy and areas, protected by distributors:*. */
export const distributorsRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const c = profileController('Distributor', distributorsService);
const id = (req: Request) => String(req.params.id);
distributorsRouter.use(authenticate);
distributorsRouter.get('/', authorize('distributors:list'), validate({ query: listDistributorsQuery }), c.list);
distributorsRouter.get('/options', authorize('distributors:list'), validate({ query: searchOnlyQuery }), c.options);
distributorsRouter.get('/linkable-users', authorize('distributors:edit'), validate({ query: searchOnlyQuery }), c.linkableUsers);
distributorsRouter.get('/hierarchy-tree', authorize('distributors:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await hierarchyService.tree());
});
distributorsRouter.get(
  '/hierarchy-history',
  authorize('distributors:list'),
  validate({ query: hierarchyHistoryQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await hierarchyService.history(req.validatedQuery as HierarchyHistoryQuery);
    sendSuccess(res, items, { meta });
  },
);
distributorsRouter.get('/eligible-parents', authorize('distributors:list'), validate({ query: eligibleParentsQuery }), async (req, res) => {
  sendSuccess(res, await hierarchyService.eligibleParents(req.validatedQuery as z.infer<typeof eligibleParentsQuery>));
});
distributorsRouter.get('/map', authorize('distributors:list'), validate({ query: mapQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await areasService.map(req.validatedQuery as z.infer<typeof mapQuery>));
});
distributorsRouter.get('/:id', authorize('distributors:view'), byId, c.get);
distributorsRouter.post('/', authorize('distributors:create'), validate({ body: createDistributorSchema }), c.create);
distributorsRouter.put('/:id', authorize('distributors:edit'), byId, validate({ body: updateDistributorSchema }), c.update);
// Activate also needs distributors:approve (checked in the service); suspend / deactivate / reactivate need edit.
distributorsRouter.patch(
  '/:id/account-status',
  authorize('distributors:edit'),
  byId,
  validate({ body: accountStatusSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorsService.setAccountStatus(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Account status updated',
    });
  },
);
distributorsRouter.patch(
  '/:id/login-permission',
  authorize('distributors:edit'),
  byId,
  validate({ body: loginPermissionSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorsService.setLogin(requireAccess(req), id(req), req.body.loginEnabled, getClientInfo(req)), {
      message: req.body.loginEnabled ? 'Login allowed' : 'Login turned off; sessions ended',
    });
  },
);
distributorsRouter.post(
  '/:id/change-parent/preview',
  authorize('distributors:edit'),
  byId,
  validate({ body: changeParentPreviewSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await hierarchyService.previewChangeParent(requireAccess(req), id(req), req.body.newParentId));
  },
);
distributorsRouter.post(
  '/:id/change-parent',
  authorize('distributors:edit'),
  byId,
  validate({ body: changeParentSchema }),
  async (req: Request, res: Response) => {
    const r = await hierarchyService.changeParent(requireAccess(req), id(req), req.body, getClientInfo(req));
    sendSuccess(res, r, { message: `Parent changed (${r.moved} move(s) recorded)` });
  },
);
distributorsRouter.get('/:id/areas', authorize('distributors:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await areasService.list(requireAccess(req), id(req)));
});
distributorsRouter.post(
  '/:id/areas',
  authorize('distributors:edit'),
  byId,
  validate({ body: addAreasSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await areasService.add(requireAccess(req), id(req), req.body, getClientInfo(req)), { message: 'Areas assigned' });
  },
);
distributorsRouter.delete(
  '/:id/areas/:locationId',
  authorize('distributors:edit'),
  validate({ params: areaParams, body: removeAreaSchema }),
  async (req: Request, res: Response) => {
    const access = requireAccess(req);
    sendSuccess(res, await areasService.remove(access, id(req), String(req.params.locationId), req.body.reason, getClientInfo(req)), {
      message: 'Area removed',
    });
  },
);
// Business profile (step 12): direct correction of any field, sensitive ones included, audited with old / new values.
distributorsRouter.put(
  '/:id/business-profile',
  authorize('distributors:edit'),
  byId,
  validate({ body: adminCorrectionSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await verificationService.correct(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Business profile corrected',
    });
  },
);
distributorsRouter.put('/:id/user', authorize('distributors:edit'), byId, validate({ body: linkUserSchema }), c.linkUser);
distributorsRouter.delete('/:id', authorize('distributors:delete'), byId, c.remove);
distributorsRouter.post('/:id/restore', authorize('distributors:delete'), byId, c.restore);
