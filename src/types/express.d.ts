import type { AccessContext } from '../shared/access/accessContext';

// Augments Express's Request with properties attached by our middleware.
declare global {
  namespace Express {
    interface Request {
      /** Correlation id set by requestId middleware. */
      id: string;
      /** Query string after Zod validation (see validate middleware). */
      validatedQuery?: Record<string, unknown>;
      /** Set by authenticate middleware on protected routes. */
      auth?: {
        userId: string;
        /** Refresh-token family id = login session id. */
        sessionId: string;
        permVersion: number;
      };
      /** Effective permissions, resolved lazily by authorize()/loadAccess(). */
      access?: AccessContext;
    }
  }
}

export {};
