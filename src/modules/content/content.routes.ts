import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize, authorizeAny, requireAccess } from '../../shared/access';
import { ForbiddenError } from '../../shared/errors/AppError';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { CONTENT_MODULES, KIND_BY_SLUG, type KindInfo } from './content.catalog';
import { progressService } from './content.progress';
import { contentService } from './content.service';
import {
  itemParams,
  moveSchema,
  kindParams,
  listContentQuery,
  profileProgressParams,
  progressQuery,
  reorderSchema,
  schemaFor,
  versionParams,
  workflowSchema,
  type ListContentQuery,
  type ProgressQuery,
} from './content.validator';

/**
 * Mounted at /api/v1/content. One API for every content section; the section (`:kind`) decides which RBAC
 * module protects the route: edu_farmer, edu_distributor, knowledge, technology, crop_guidance, banners.
 * Actions: list / view / create / edit; approve = publish, return, archive, restore and order (order is not
 * versioned: it changes the live list at once); export = progress CSV (educational sections).
 * Progress lists show full mobile numbers only to users who may list the farmers / distributors.
 */
export const contentRouter = Router();

type Action = 'list' | 'view' | 'create' | 'edit' | 'approve' | 'export';
// Guards are built once at startup so every permission key is registered (and checked) like any route's.
const guards = new Map<string, RequestHandler>();
for (const m of CONTENT_MODULES) {
  for (const a of ['list', 'view', 'create', 'edit', 'approve'] as const) guards.set(`${m}:${a}`, authorize(`${m}:${a}`));
  if (m === 'edu_farmer' || m === 'edu_distributor') guards.set(`${m}:export`, authorize(`${m}:export`));
  guards.set(`${m}:edit|approve`, authorizeAny(`${m}:edit`, `${m}:approve`));
}
const info = (req: Request): KindInfo => KIND_BY_SLUG.get(String(req.params.kind))!;
const guard = (action: Action | 'edit|approve') => (req: Request, res: Response, next: NextFunction) =>
  guards.get(`${info(req).module}:${action}`)!(req, res, next);
/** The body schema depends on the section. */
const body = (req: Request, res: Response, next: NextFunction) => validate({ body: schemaFor(info(req).kind) })(req, res, next);
const id = (req: Request) => String(req.params.id);

const byKind = validate({ params: kindParams });
const byItem = validate({ params: itemParams });

contentRouter.use(authenticate);

// One farmer's / distributor's education status (Farmer / Distributor record → Education tab).
contentRouter.get(
  '/education/:app/:profileId',
  validate({ params: profileProgressParams }),
  (req: Request, res: Response, next: NextFunction) =>
    guards.get(req.params.app === 'farmer' ? 'edu_farmer:view' : 'edu_distributor:view')!(req, res, next),
  async (req: Request, res: Response) => {
    sendSuccess(res, await progressService.forProfile(req.params.app as 'farmer' | 'distributor', String(req.params.profileId)));
  },
);

contentRouter.get('/:kind', byKind, guard('list'), validate({ query: listContentQuery }), async (req: Request, res: Response) => {
  const r = await contentService.list(info(req), req.validatedQuery as ListContentQuery);
  sendSuccess(res, r.items, { meta: r.meta });
});
contentRouter.post('/:kind', byKind, guard('create'), body, async (req: Request, res: Response) => {
  sendSuccess(res, await contentService.create(requireAccess(req), info(req), req.body, getClientInfo(req)), {
    statusCode: 201,
    message: `${info(req).label} saved as draft`,
  });
});
contentRouter.put('/:kind/sequence', byKind, guard('approve'), validate({ body: reorderSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await contentService.reorder(requireAccess(req), info(req), req.body.ids, getClientInfo(req)), {
    message: 'Order saved',
  });
});
contentRouter.post('/:kind/:id/move', byItem, guard('approve'), validate({ body: moveSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await contentService.move(requireAccess(req), info(req), id(req), req.body.direction, getClientInfo(req)), {
    message: 'Order saved',
  });
});
contentRouter.get('/:kind/:id', byItem, guard('view'), async (req: Request, res: Response) => {
  sendSuccess(res, await contentService.get(info(req), id(req)));
});
contentRouter.put('/:kind/:id', byItem, guard('edit'), body, async (req: Request, res: Response) => {
  sendSuccess(res, await contentService.update(requireAccess(req), info(req), id(req), req.body, getClientInfo(req)), {
    message: 'Saved as draft',
  });
});
contentRouter.post(
  '/:kind/:id/workflow',
  byItem,
  guard('edit|approve'),
  validate({ body: workflowSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await contentService.workflow(requireAccess(req), info(req), id(req), req.body, getClientInfo(req)));
  },
);
contentRouter.get(
  '/:kind/:id/versions/:version',
  validate({ params: versionParams }),
  guard('view'),
  async (req: Request, res: Response) => {
    sendSuccess(res, await contentService.version(info(req), id(req), Number(req.params.version)));
  },
);
contentRouter.get('/:kind/:id/progress', byItem, guard('view'), validate({ query: progressQuery }), async (req: Request, res: Response) => {
  const q = req.validatedQuery as ProgressQuery;
  const access = requireAccess(req);
  const kind = info(req);
  if (q.format === 'csv' && !access.can(`${kind.module}:export`)) throw new ForbiddenError(`Missing permission: ${kind.module}:export`);
  const showMobile = access.can(kind.app === 'DISTRIBUTOR' ? 'distributors:list' : 'farmers:list');
  const { all, ...r } = await progressService.forItem(kind, id(req), q, showMobile);
  if (q.format === 'csv') {
    const item = await contentService.get(info(req), id(req));
    return progressService.exportCsv(res, info(req), (item.title as { en: string }).en, all);
  }
  sendSuccess(res, { published: r.published, requiredVersion: r.requiredVersion, summary: r.summary, items: r.items }, { meta: r.meta });
});
