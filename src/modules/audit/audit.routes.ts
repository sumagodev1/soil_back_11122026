import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { auditLogsService as s } from './audit.service';
import {
  exportAuditQuery,
  listAuditQuery,
  listLoginAttemptsQuery,
  type ExportAuditQuery,
  type ListAuditQuery,
  type ListLoginAttemptsQuery,
} from './audit.validator';

/**
 * Mounted at /api/v1/audit-logs. Read-only by design: audit records are append-only and
 * there is no endpoint to edit or delete them.
 */
export const auditRouter = Router();

const c = {
  async list(req: Request, res: Response) {
    const { items, meta } = await s.list(requireAccess(req), req.validatedQuery as ListAuditQuery);
    sendSuccess(res, items, { meta });
  },
  async meta(_req: Request, res: Response) {
    sendSuccess(res, await s.meta());
  },
  async exportCsv(req: Request, res: Response) {
    await s.exportCsv(requireAccess(req), req.validatedQuery as ExportAuditQuery, res, getClientInfo(req));
  },
  async loginAttempts(req: Request, res: Response) {
    const { items, meta } = await s.loginAttempts(requireAccess(req), req.validatedQuery as ListLoginAttemptsQuery);
    sendSuccess(res, items, { meta });
  },
  async get(req: Request, res: Response) {
    sendSuccess(res, await s.get(requireAccess(req), String(req.params.id)));
  },
};

auditRouter.use(authenticate);
auditRouter.get('/', authorize('audit_logs:list'), validate({ query: listAuditQuery }), c.list);
auditRouter.get('/meta', authorize('audit_logs:list'), c.meta);
auditRouter.get('/export', authorize('audit_logs:export'), validate({ query: exportAuditQuery }), c.exportCsv);
auditRouter.get('/login-attempts', authorize('audit_logs:list'), validate({ query: listLoginAttemptsQuery }), c.loginAttempts);
auditRouter.get('/:id', authorize('audit_logs:view'), validate({ params: commonSchemas.uuidParam }), c.get);
