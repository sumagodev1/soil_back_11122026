import { Router, type Request, type Response } from 'express';
import { commonSchemas, validate } from '../../middleware/validate';
import { ValidationError } from '../../shared/errors/AppError';
import { sendSuccess } from '../../utils/apiResponse';
import { idempotencyKey } from '../commerce/commerce.validator';
import { apiBase } from '../files/uploads.routes';
import { farmerGuard, meOf } from './farmer-app.guard';
import { educationService } from './education.service';
import {
  appLang,
  articleProgressSchema,
  langOnlyQuery,
  markReadSchema,
  videoProgressSchema,
  type ArticleProgressInput,
  type MarkReadInput,
  type VideoProgressInput,
} from './education.validator';

/**
 * Farmer App API: mandatory education F3.1–F3.8 (contract "education"), mounted in src/routes.ts at /farmer/education
 * (before farmerAppRouter). Router-level guard: every route here needs the caller's own farmer profile.
 */
export const farmerEducationRouter = Router();
farmerEducationRouter.use(...farmerGuard);

const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => req.params.id as string;
const lang = (req: Request, res: Response) => appLang(req, meOf(res));
function idemKey(req: Request) {
  const r = idempotencyKey.safeParse(req.header('Idempotency-Key') ?? undefined);
  if (!r.success) throw new ValidationError([{ field: 'headers.Idempotency-Key', message: 'Idempotency-Key: 1–64 characters' }]);
  return r.data;
}

farmerEducationRouter.get('/summary', async (_req: Request, res: Response) => {
  sendSuccess(res, await educationService.summary(meOf(res)));
});
farmerEducationRouter.get('/videos', validate({ query: langOnlyQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await educationService.videos(meOf(res), lang(req, res), apiBase(req)));
});
farmerEducationRouter.get('/videos/:id', byId, validate({ query: langOnlyQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await educationService.video(meOf(res), id(req), lang(req, res), apiBase(req)));
});
farmerEducationRouter.post('/videos/:id/progress', byId, validate({ body: videoProgressSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await educationService.videoProgress(meOf(res), id(req), req.body as VideoProgressInput));
});
farmerEducationRouter.get('/articles', validate({ query: langOnlyQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await educationService.articles(meOf(res), lang(req, res), apiBase(req)));
});
farmerEducationRouter.get('/articles/:id', byId, validate({ query: langOnlyQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await educationService.article(meOf(res), id(req), lang(req, res), apiBase(req)));
});
farmerEducationRouter.post(
  '/articles/:id/progress',
  byId,
  validate({ body: articleProgressSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await educationService.articleProgress(meOf(res), id(req), req.body as ArticleProgressInput));
  },
);
farmerEducationRouter.post('/articles/:id/mark-read', byId, validate({ body: markReadSchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await educationService.markRead(meOf(res), id(req), req.body as MarkReadInput, key);
  sendSuccess(res, r, { message: 'Marked as read.' });
});
