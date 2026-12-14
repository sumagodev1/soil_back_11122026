import { Router, type NextFunction, type Request, type Response } from 'express';
import { commonSchemas, validate } from '../../middleware/validate';
import { requireAccess } from '../../shared/access';
import { ValidationError } from '../../shared/errors/AppError';
import { sendSuccess } from '../../utils/apiResponse';
import { idempotencyKey } from '../commerce/commerce.validator';
import { apiBase } from '../files/uploads.routes';
import { assertApproved } from './distributor-app.service';
import { distributorLearningService, type LearningMe } from './learning.service';
import {
  articleProgressSchema,
  learningLang,
  learningLangQuery,
  learningListQuery,
  markReadSchema,
  summaryNoteSchema,
  videoProgressSchema,
  type ArticleProgressInput,
  type LearningListQuery,
  type MarkReadInput,
  type SummaryNoteInput,
  type VideoProgressInput,
} from './learning.validator';

/**
 * Distributor App learning (D9.1–D9.9) under /api/v1/distributor/learning. Mounted inside distributorAppRouter after its
 * authenticate + own-profile guard (res.locals.distributorId = the caller's profile). Approved profiles only
 * (403 PROFILE_NOT_APPROVED), applied per route so routers mounted after this one are not affected. Only content
 * assigned to the caller (404 otherwise).
 */
export const distributorLearningRouter = Router();

function approved(_req: Request, res: Response, next: NextFunction) {
  assertApproved(res.locals.verificationStatus);
  next();
}

const me = (req: Request, res: Response): LearningMe => ({
  userId: requireAccess(req).userId,
  profileId: String(res.locals.distributorId),
});
const id = validate({ params: commonSchemas.uuidParam });
/** 🔒 optional Idempotency-Key header (≤ 64 characters). */
function idemKey(req: Request) {
  const r = idempotencyKey.safeParse(req.header('Idempotency-Key') ?? undefined);
  if (!r.success) throw new ValidationError([{ field: 'headers.Idempotency-Key', message: 'Idempotency-Key: 1–64 characters' }]);
  return r.data;
}

distributorLearningRouter.get('/learning/summary', approved, async (req: Request, res: Response) => {
  sendSuccess(res, await distributorLearningService.summary(me(req, res)));
});

distributorLearningRouter.get('/learning/videos', approved, validate({ query: learningListQuery }), async (req: Request, res: Response) => {
  const q = req.validatedQuery as LearningListQuery;
  const { items, meta } = await distributorLearningService.videos(me(req, res), q, learningLang(req), apiBase(req));
  sendSuccess(res, items, { meta });
});
distributorLearningRouter.get(
  '/learning/videos/:id',
  approved,
  id,
  validate({ query: learningLangQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorLearningService.video(me(req, res), String(req.params.id), learningLang(req), apiBase(req)));
  },
);
distributorLearningRouter.post(
  '/learning/videos/:id/progress',
  approved,
  id,
  validate({ body: videoProgressSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorLearningService.videoProgress(me(req, res), String(req.params.id), req.body as VideoProgressInput));
  },
);
distributorLearningRouter.post(
  '/learning/videos/:id/summary-note',
  approved,
  id,
  validate({ body: summaryNoteSchema }),
  async (req: Request, res: Response) => {
    const key = idemKey(req);
    const r = await distributorLearningService.summaryNote(me(req, res), String(req.params.id), (req.body as SummaryNoteInput).note, key);
    sendSuccess(res, r, { message: 'Summary note submitted' });
  },
);

distributorLearningRouter.get(
  '/learning/articles',
  approved,
  validate({ query: learningListQuery }),
  async (req: Request, res: Response) => {
    const q = req.validatedQuery as LearningListQuery;
    const { items, meta } = await distributorLearningService.articles(me(req, res), q, learningLang(req), apiBase(req));
    sendSuccess(res, items, { meta });
  },
);
distributorLearningRouter.get(
  '/learning/articles/:id',
  approved,
  id,
  validate({ query: learningLangQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorLearningService.article(me(req, res), String(req.params.id), learningLang(req), apiBase(req)));
  },
);
distributorLearningRouter.post(
  '/learning/articles/:id/progress',
  approved,
  id,
  validate({ body: articleProgressSchema }),
  async (req: Request, res: Response) => {
    const r = await distributorLearningService.articleProgress(me(req, res), String(req.params.id), req.body as ArticleProgressInput);
    sendSuccess(res, r);
  },
);
distributorLearningRouter.post(
  '/learning/articles/:id/mark-read',
  approved,
  id,
  validate({ body: markReadSchema }),
  async (req: Request, res: Response) => {
    const key = idemKey(req);
    const r = await distributorLearningService.markRead(me(req, res), String(req.params.id), req.body as MarkReadInput, key);
    sendSuccess(res, r, { message: 'Article marked as read' });
  },
);
