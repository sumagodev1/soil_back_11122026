import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { loadAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { filesService } from './files.service';
import { fileUrlQuery } from './files.validator';
import { apiBase } from './uploads.routes';

/** Mounted at /api/v1/files. Short-lived links to open a file the user may access (C15). */
export const filesRouter = Router();

filesRouter.get('/url', authenticate, validate({ query: fileUrlQuery }), async (req: Request, res: Response) => {
  const { fileKey } = req.validatedQuery as { fileKey: string };
  sendSuccess(res, await filesService.url(await loadAccess(req), fileKey, apiBase(req)));
});
// The signed token is the credential; it expires after a few minutes.
filesRouter.get('/download/:token', async (req: Request, res: Response) => {
  const { file, stream, size } = await filesService.open(String(req.params.token));
  res.status(200).type(file.mimeType).setHeader('Content-Length', size);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const inline = file.mimeType.startsWith('image/') || file.mimeType === 'application/pdf';
  res.attachment(file.originalName);
  if (inline) res.setHeader('Content-Disposition', String(res.getHeader('Content-Disposition')).replace(/^attachment/, 'inline'));
  stream.pipe(res);
});
