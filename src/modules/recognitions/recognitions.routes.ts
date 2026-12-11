import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { recognitionsService } from './recognitions.service';
import {
  recognitionOfficersQuery,
  recognitionSchema,
  recognitionsQuery,
  type RecognitionInput,
  type RecognitionOfficersQuery,
  type RecognitionsQuery,
} from './recognitions.validator';

/**
 * Step 18b admin APIs, mounted at /api/v1/recognitions (recognitions:*; OWN scope = sent by the caller). Sent
 * recognitions are never edited or deleted. Fixed sub-paths come before /:id.
 */
const byId = validate({ params: commonSchemas.uuidParam });

export const recognitionsRouter = Router();
recognitionsRouter.use(authenticate);
recognitionsRouter.get(
  '/officers',
  authorize('recognitions:list'),
  validate({ query: recognitionOfficersQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await recognitionsService.officers(req.validatedQuery as RecognitionOfficersQuery));
  },
);
recognitionsRouter.get('/', authorize('recognitions:list'), validate({ query: recognitionsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await recognitionsService.list(requireAccess(req), req.validatedQuery as RecognitionsQuery);
  sendSuccess(res, items, { meta });
});
recognitionsRouter.post(
  '/preview',
  authorize('recognitions:create'),
  validate({ body: recognitionSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await recognitionsService.preview(req.body as RecognitionInput));
  },
);
recognitionsRouter.post(
  '/',
  authorize('recognitions:create'),
  validate({ body: recognitionSchema }),
  async (req: Request, res: Response) => {
    const r = await recognitionsService.send(requireAccess(req), req.body as RecognitionInput, getClientInfo(req));
    sendSuccess(res, r, { statusCode: 201, message: 'Recognition sent' });
  },
);
recognitionsRouter.get('/:id', authorize('recognitions:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await recognitionsService.get(requireAccess(req), String(req.params.id)));
});
