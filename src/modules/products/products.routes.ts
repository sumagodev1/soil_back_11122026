import express, { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { analysePrices, buildPriceTemplate, commitPrices } from './products.bulk';
import { pricingTiers } from './products.pricing';
import { productsService } from './products.service';
import {
  bulkCommitQuery,
  createProductSchema,
  listProductsQuery,
  packParams,
  packSchema,
  packStatusSchema,
  productStatusSchema,
  setPricesSchema,
  updateProductSchema,
  type ListProductsQuery,
} from './products.validator';

/** Mounted at /api/v1/products. SCT products, pack sizes and prices, protected by products:*. */
export const productsRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const byPack = validate({ params: packParams });
const id = (req: Request) => String(req.params.id);
const upload = express.raw({ type: () => true, limit: '5mb' });
const fileOf = (req: Request) => (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));

productsRouter.use(authenticate);
productsRouter.get('/', authorize('products:list'), validate({ query: listProductsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await productsService.list(req.validatedQuery as ListProductsQuery);
  sendSuccess(res, items, { meta });
});
productsRouter.get('/price-columns', authorize('products:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await pricingTiers());
});
// Bulk Price Upload: the file is the raw request body (.xlsx or .csv), 5 MB at most.
productsRouter.get('/prices/bulk/template', authorize('products:edit'), async (_req: Request, res: Response) => {
  res
    .status(200)
    .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .attachment('sct-product-prices.xlsx')
    .send(await buildPriceTemplate());
});
productsRouter.post('/prices/bulk/preview', authorize('products:edit'), upload, async (req: Request, res: Response) => {
  sendSuccess(res, await analysePrices(fileOf(req)));
});
productsRouter.post(
  '/prices/bulk/commit',
  authorize('products:edit'),
  validate({ query: bulkCommitQuery }),
  upload,
  async (req: Request, res: Response) => {
    const q = req.validatedQuery as { effectiveFrom: string; reason: string };
    const r = await commitPrices(requireAccess(req), fileOf(req), q.effectiveFrom, q.reason, getClientInfo(req));
    sendSuccess(res, r, { message: `Prices imported for ${r.imported} pack(s)` });
  },
);
productsRouter.get('/:id', authorize('products:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await productsService.get(id(req)));
});
productsRouter.get('/:id/price-history', authorize('products:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await productsService.history(id(req)));
});
productsRouter.post('/', authorize('products:create'), validate({ body: createProductSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await productsService.create(requireAccess(req), req.body, getClientInfo(req)), {
    statusCode: 201,
    message: 'Product created. Set its prices, then activate it.',
  });
});
productsRouter.put(
  '/:id',
  authorize('products:edit'),
  byId,
  validate({ body: updateProductSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await productsService.update(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Product updated',
    });
  },
);
productsRouter.patch(
  '/:id/status',
  authorize('products:edit'),
  byId,
  validate({ body: productStatusSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await productsService.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req)), {
      message: req.body.isActive ? 'Product active' : 'Product inactive',
    });
  },
);
productsRouter.post('/:id/packs', authorize('products:edit'), byId, validate({ body: packSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await productsService.addPack(requireAccess(req), id(req), req.body, getClientInfo(req)), {
    statusCode: 201,
    message: 'Pack size added',
  });
});
productsRouter.patch(
  '/:id/packs/:packId/status',
  authorize('products:edit'),
  byPack,
  validate({ body: packStatusSchema }),
  async (req: Request, res: Response) => {
    const r = await productsService.setPackStatus(
      requireAccess(req),
      id(req),
      String(req.params.packId),
      req.body.isActive,
      getClientInfo(req),
    );
    sendSuccess(res, r, { message: 'Pack size updated' });
  },
);
productsRouter.put(
  '/:id/packs/:packId/prices',
  authorize('products:edit'),
  byPack,
  validate({ body: setPricesSchema }),
  async (req: Request, res: Response) => {
    const r = await productsService.setPrices(requireAccess(req), id(req), String(req.params.packId), req.body, getClientInfo(req));
    sendSuccess(res, r, { message: r.warnings.length ? 'Prices saved with warnings' : 'Prices saved' });
  },
);
