import { Router, type Request, type Response } from 'express';
import { validate } from '../../middleware/validate';
import { sendSuccess } from '../../utils/apiResponse';
import { apiBase } from '../files/uploads.routes';
import { contentLang } from './content-app.shared';
import { farmerContentService as svc } from './content-app.service';
import {
  categoryParams,
  cropParams,
  cropsQuery,
  faqsQuery,
  guidanceQuery,
  idParams,
  knowledgeListQuery,
  productsQuery,
  savedParams,
  type CropsQuery,
  type FaqsQuery,
  type GuidanceQuery,
  type KnowledgeListQuery,
  type ProductsQuery,
  type SavedParams,
} from './content-app.validator';
import { ensureOwnFarmer, meOf } from './farmer-app.guard';

/**
 * Farmer App API: technology, products, calculator, crop guidance, Knowledge Centre, saved items (contract "content":
 * F7.1–F7.15), paths relative to /farmer. Mounted in src/routes.ts at /farmer AFTER farmerAppRouter; the own-farmer
 * guard has run (res.locals.farmer, see meOf). Read-only, except Save / Unsave (no audit, no notifications).
 */
export const farmerContentRouter = Router();
farmerContentRouter.use(ensureOwnFarmer);

const lang = (req: Request, res: Response) => contentLang(req, meOf(res));
const id = (req: Request) => String(req.params.id);
const byId = validate({ params: idParams });
const q = <T>(req: Request) => req.validatedQuery as T;

// SCT technology (F19 / F20).
farmerContentRouter.get('/technology', async (req: Request, res: Response) => {
  sendSuccess(res, await svc.technology(lang(req, res), apiBase(req)));
});
farmerContentRouter.get('/technology/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.technologyTopic(id(req), lang(req, res), apiBase(req)));
});

// Products (F21 / F22) and the calculator (F23).
farmerContentRouter.get('/products', validate({ query: productsQuery }), async (req: Request, res: Response) => {
  const r = await svc.products(q<ProductsQuery>(req), lang(req, res), apiBase(req));
  sendSuccess(res, r.items, { meta: r.meta });
});
farmerContentRouter.get('/products/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.product(id(req), lang(req, res), apiBase(req)));
});
farmerContentRouter.get('/calculator/products', async (req: Request, res: Response) => {
  sendSuccess(res, await svc.calculator(lang(req, res)));
});

// Crop guidance (F24 – F26).
farmerContentRouter.get('/crops', validate({ query: cropsQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await svc.crops(meOf(res), q<CropsQuery>(req), lang(req, res), apiBase(req)));
});
farmerContentRouter.get(
  '/crops/:cropId/guidance',
  validate({ params: cropParams, query: guidanceQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await svc.guidance(meOf(res), String(req.params.cropId), q<GuidanceQuery>(req), lang(req, res), apiBase(req)));
  },
);
farmerContentRouter.get(
  '/crops/:cropId/guidance/categories/:categoryId',
  validate({ params: categoryParams, query: guidanceQuery }),
  async (req: Request, res: Response) => {
    const r = await svc.guidanceCategory(
      meOf(res),
      String(req.params.cropId),
      String(req.params.categoryId),
      q<GuidanceQuery>(req),
      lang(req, res),
      apiBase(req),
    );
    sendSuccess(res, r);
  },
);

// Knowledge Centre (F27 – F30).
farmerContentRouter.get('/knowledge/videos', validate({ query: knowledgeListQuery }), async (req: Request, res: Response) => {
  const r = await svc.videos(meOf(res), q<KnowledgeListQuery>(req), lang(req, res), apiBase(req));
  sendSuccess(res, r.items, { meta: r.meta });
});
farmerContentRouter.get('/knowledge/videos/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.video(meOf(res), id(req), lang(req, res), apiBase(req)));
});
farmerContentRouter.get('/knowledge/articles', validate({ query: knowledgeListQuery }), async (req: Request, res: Response) => {
  const r = await svc.articles(meOf(res), q<KnowledgeListQuery>(req), lang(req, res), apiBase(req));
  sendSuccess(res, r.items, { meta: r.meta });
});
farmerContentRouter.get('/knowledge/articles/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.article(meOf(res), id(req), lang(req, res), apiBase(req)));
});
farmerContentRouter.get('/knowledge/faqs', validate({ query: faqsQuery }), async (req: Request, res: Response) => {
  const r = await svc.faqs(q<FaqsQuery>(req), lang(req, res), apiBase(req));
  sendSuccess(res, r.items, { meta: r.meta });
});
farmerContentRouter.get('/knowledge/saved', async (req: Request, res: Response) => {
  sendSuccess(res, await svc.saved(meOf(res), lang(req, res), apiBase(req)));
});
farmerContentRouter.post('/knowledge/saved/:type/:id', validate({ params: savedParams }), async (req: Request, res: Response) => {
  const p = req.params as unknown as SavedParams;
  sendSuccess(res, await svc.save(meOf(res), p.type, p.id), { message: 'Saved.' });
});
farmerContentRouter.delete('/knowledge/saved/:type/:id', validate({ params: savedParams }), async (req: Request, res: Response) => {
  const p = req.params as unknown as SavedParams;
  sendSuccess(res, await svc.unsave(meOf(res), p.type, p.id), { message: 'Removed from saved.' });
});
