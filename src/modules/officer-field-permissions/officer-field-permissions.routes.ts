import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { officerFieldPermissionsService } from './officer-field-permissions.service';
import { updateOfficerFieldPermissionsSchema, type UpdateOfficerFieldPermissionsInput } from './officer-field-permissions.validator';

/**
 * Mounted at /api/v1/officer-field-permissions. Admin Panel A19 "Farmer Field-level Permissions" (Masters):
 * masters:list to view, masters:edit to change.
 */
export const officerFieldPermissionsRouter = Router();

officerFieldPermissionsRouter.use(authenticate);
officerFieldPermissionsRouter.get('/', authorize('masters:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await officerFieldPermissionsService.get());
});
officerFieldPermissionsRouter.put(
  '/',
  authorize('masters:edit'),
  validate({ body: updateOfficerFieldPermissionsSchema }),
  async (req: Request, res: Response) => {
    const { enabledKeys, reason } = req.body as UpdateOfficerFieldPermissionsInput;
    const out = await officerFieldPermissionsService.update(requireAccess(req), enabledKeys, reason, getClientInfo(req));
    sendSuccess(res, out.data, { message: out.changed ? 'Field permissions saved' : 'No changes.' });
  },
);
