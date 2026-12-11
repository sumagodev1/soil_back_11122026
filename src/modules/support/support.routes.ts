import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { typeRulesService } from './support.rules.service';
import { ticketsService } from './support.tickets.service';
import {
  assigneesQuery,
  assignTicketSchema,
  exportTicketsQuery,
  ticketMessageSchema,
  ticketStatusSchema,
  ticketsQuery,
  typeRulesSchema,
  type AssigneesQuery,
  type AssignTicketInput,
  type ExportTicketsQuery,
  type TicketMessageInput,
  type TicketsQuery,
  type TicketStatusInput,
  type TypeRulesInput,
} from './support.validator';

/**
 * Step 15 admin APIs. Mounted at /api/v1/support-tickets (support_tickets:*) and /api/v1/support-ticket-types
 * (type rules). The farmer record's Support tab lives in the farmers router; the Farmer app's Help & Support in
 * the farmer-app router.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

export const supportTicketsRouter = Router();
supportTicketsRouter.use(authenticate);
supportTicketsRouter.get('/', authorize('support_tickets:list'), validate({ query: ticketsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await ticketsService.list(requireAccess(req), req.validatedQuery as TicketsQuery);
  sendSuccess(res, items, { meta });
});
supportTicketsRouter.get('/counts', authorize('support_tickets:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await ticketsService.counts(requireAccess(req)));
});
supportTicketsRouter.get(
  '/repeated',
  authorize('support_tickets:list'),
  validate({ query: ticketsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await ticketsService.list(requireAccess(req), req.validatedQuery as TicketsQuery, { repeatedOnly: true });
    sendSuccess(res, items, { meta });
  },
);
supportTicketsRouter.get(
  '/export',
  authorize('support_tickets:export'),
  validate({ query: exportTicketsQuery }),
  async (req: Request, res: Response) => {
    await ticketsService.exportCsv(requireAccess(req), req.validatedQuery as ExportTicketsQuery, res, getClientInfo(req));
  },
);
supportTicketsRouter.get(
  '/assignees',
  authorize('support_tickets:edit'),
  validate({ query: assigneesQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await ticketsService.assignees(requireAccess(req), (req.validatedQuery as AssigneesQuery).ticketId));
  },
);
supportTicketsRouter.get('/:id', authorize('support_tickets:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await ticketsService.get(requireAccess(req), id(req)));
});
supportTicketsRouter.post(
  '/:id/messages',
  authorize('support_tickets:create'),
  byId,
  validate({ body: ticketMessageSchema }),
  async (req: Request, res: Response) => {
    const input = req.body as TicketMessageInput;
    const m = await ticketsService.addMessage(requireAccess(req), id(req), input, getClientInfo(req));
    sendSuccess(res, m, { statusCode: 201, message: input.internal ? 'Internal note added' : 'Reply sent' });
  },
);
supportTicketsRouter.patch(
  '/:id/assign',
  authorize('support_tickets:edit'),
  byId,
  validate({ body: assignTicketSchema }),
  async (req: Request, res: Response) => {
    const input = req.body as AssignTicketInput;
    const t = await ticketsService.assign(requireAccess(req), id(req), input, getClientInfo(req));
    sendSuccess(res, t, { message: input.assigneeId ? 'Ticket assigned' : 'Ticket unassigned' });
  },
);
supportTicketsRouter.patch(
  '/:id/status',
  authorize('support_tickets:edit'),
  byId,
  validate({ body: ticketStatusSchema }),
  async (req: Request, res: Response) => {
    const t = await ticketsService.setStatus(requireAccess(req), id(req), req.body as TicketStatusInput, getClientInfo(req));
    sendSuccess(res, t, { message: 'Status updated' });
  },
);

export const supportTicketTypesRouter = Router();
supportTicketTypesRouter.use(authenticate);
supportTicketTypesRouter.get('/', authorize('support_tickets:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await typeRulesService.list());
});
supportTicketTypesRouter.put(
  '/',
  authorize('support_tickets:edit'),
  validate({ body: typeRulesSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await typeRulesService.save(requireAccess(req), req.body as TypeRulesInput, getClientInfo(req)), {
      message: 'Ticket types saved',
    });
  },
);
