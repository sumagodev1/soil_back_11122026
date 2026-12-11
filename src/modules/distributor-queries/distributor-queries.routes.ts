import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { queriesService } from './distributor-queries.service';
import {
  closeQuerySchema,
  queriesQuery,
  queryReplySchema,
  type CloseQueryInput,
  type QueriesQuery,
  type QueryReplyInput,
} from './distributor-queries.validator';

/**
 * Step 15 admin APIs, mounted at /api/v1/distributor-queries (distributor_queries:*). The Distributor app's own
 * queries live in the distributor-app router.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

export const distributorQueriesRouter = Router();
distributorQueriesRouter.use(authenticate);
distributorQueriesRouter.get(
  '/',
  authorize('distributor_queries:list'),
  validate({ query: queriesQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await queriesService.list(requireAccess(req), req.validatedQuery as QueriesQuery);
    sendSuccess(res, items, { meta });
  },
);
distributorQueriesRouter.get('/counts', authorize('distributor_queries:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await queriesService.counts(requireAccess(req)));
});
distributorQueriesRouter.get('/:id', authorize('distributor_queries:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await queriesService.get(requireAccess(req), id(req)));
});
distributorQueriesRouter.post(
  '/:id/messages',
  authorize('distributor_queries:create'),
  byId,
  validate({ body: queryReplySchema }),
  async (req: Request, res: Response) => {
    const m = await queriesService.reply(requireAccess(req), id(req), req.body as QueryReplyInput, getClientInfo(req));
    sendSuccess(res, m, { statusCode: 201, message: 'Reply sent' });
  },
);
distributorQueriesRouter.post(
  '/:id/close',
  authorize('distributor_queries:edit'),
  byId,
  validate({ body: closeQuerySchema }),
  async (req: Request, res: Response) => {
    const q = await queriesService.close(requireAccess(req), id(req), req.body as CloseQueryInput, getClientInfo(req));
    sendSuccess(res, q, { message: 'Query closed' });
  },
);
