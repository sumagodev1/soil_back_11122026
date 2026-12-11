import type { Request, Response } from 'express';
import { z } from 'zod';
import { requireAccess, type AccessContext } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo, type ClientInfo } from '../../utils/requestContext';
import type { StatusInput } from './profiles.shared';

/** What every profile service offers. Each kind's routes file declares the same routes with these handlers. */
export interface ProfileService<Q, C, U> {
  list(access: AccessContext, q: Q): Promise<{ items: unknown[]; meta: unknown }>;
  options(access: AccessContext, q: { search?: string }): Promise<unknown[]>;
  linkableUsers(access: AccessContext, search?: string): Promise<unknown[]>;
  get(access: AccessContext, id: string): Promise<unknown>;
  create(access: AccessContext, body: C, client: ClientInfo): Promise<unknown>;
  update(access: AccessContext, id: string, body: U, client: ClientInfo): Promise<unknown>;
  /** Officers and farmers; distributors have Account Status and Login Permission routes instead. */
  setStatus?(access: AccessContext, id: string, body: StatusInput, client: ClientInfo): Promise<unknown>;
  linkUser(access: AccessContext, id: string, userId: string | null, client: ClientInfo): Promise<unknown>;
  remove(access: AccessContext, id: string, client: ClientInfo): Promise<void>;
  restore(access: AccessContext, id: string, client: ClientInfo): Promise<unknown>;
}

export const searchOnlyQuery = z.object({
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),
});

export function profileController<Q, C, U>(label: string, service: ProfileService<Q, C, U>) {
  const id = (req: Request) => String(req.params.id);
  return {
    async list(req: Request, res: Response) {
      const { items, meta } = await service.list(requireAccess(req), req.validatedQuery as Q);
      sendSuccess(res, items, { meta: meta as never });
    },
    async options(req: Request, res: Response) {
      sendSuccess(res, await service.options(requireAccess(req), req.validatedQuery as { search?: string }));
    },
    async linkableUsers(req: Request, res: Response) {
      sendSuccess(res, await service.linkableUsers(requireAccess(req), (req.validatedQuery as { search?: string }).search));
    },
    async get(req: Request, res: Response) {
      sendSuccess(res, await service.get(requireAccess(req), id(req)));
    },
    async create(req: Request, res: Response) {
      sendSuccess(res, await service.create(requireAccess(req), req.body as C, getClientInfo(req)), {
        statusCode: 201,
        message: `${label} created`,
      });
    },
    async update(req: Request, res: Response) {
      sendSuccess(res, await service.update(requireAccess(req), id(req), req.body as U, getClientInfo(req)), {
        message: `${label} updated`,
      });
    },
    async setStatus(req: Request, res: Response) {
      sendSuccess(res, await service.setStatus!(requireAccess(req), id(req), req.body as StatusInput, getClientInfo(req)), {
        message: `${label} updated`,
      });
    },
    async linkUser(req: Request, res: Response) {
      const userId = (req.body as { userId: string | null }).userId;
      sendSuccess(res, await service.linkUser(requireAccess(req), id(req), userId, getClientInfo(req)), {
        message: userId ? 'User linked' : 'User unlinked',
      });
    },
    async remove(req: Request, res: Response) {
      await service.remove(requireAccess(req), id(req), getClientInfo(req));
      sendSuccess(res, null, { message: `${label} deleted` });
    },
    async restore(req: Request, res: Response) {
      sendSuccess(res, await service.restore(requireAccess(req), id(req), getClientInfo(req)), { message: `${label} restored` });
    },
  };
}
