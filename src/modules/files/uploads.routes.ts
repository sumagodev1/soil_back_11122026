import express, { Router, type Request, type Response } from 'express';
import { env } from '../../config/env';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { loadAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { filesService } from './files.service';
import { presignSchema } from './files.validator';

/** Mounted at /api/v1/uploads. Step 1 and 2 of the upload flow (Development Plan §13.1.5). */
export const uploadsRouter = Router();
export const apiBase = (req: Request) => `${req.protocol}://${req.headers.host}${env.API_PREFIX}`;

uploadsRouter.get('/purposes', authenticate, async (_req: Request, res: Response) => {
  sendSuccess(
    res,
    filesService.purposes().map((p) => ({ code: p.code, label: p.label, types: p.kinds, maxMb: p.maxMb })),
  );
});
// Any signed-in user; the purpose decides who may upload (app role or permission).
uploadsRouter.post('/presign', authenticate, validate({ body: presignSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await filesService.presign(await loadAccess(req), req.body, apiBase(req)));
});
// The signed token in the URL is the credential (it works like a pre-signed storage URL). 50 MB hard cap.
uploadsRouter.put('/:token', express.raw({ type: () => true, limit: '50mb' }), async (req: Request, res: Response) => {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  sendSuccess(res, await filesService.receive(String(req.params.token), body), { message: 'File uploaded' });
});
