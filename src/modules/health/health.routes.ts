import { Router } from 'express';
import { checkDatabaseConnection } from '../../database/prisma';

/**
 * GET /health        - liveness: the process is up
 * GET /health/ready  - readiness: the process can reach PostgreSQL
 */
export const healthRouter = Router();

healthRouter.get('/', (_req, res) => {
  res.json({ success: true, data: { status: 'ok', uptime: Math.round(process.uptime()), timestamp: new Date().toISOString() } });
});

healthRouter.get('/ready', async (_req, res) => {
  try {
    await checkDatabaseConnection();
    res.json({ success: true, data: { status: 'ready', database: 'up' } });
  } catch {
    res.status(503).json({
      success: false,
      error: { code: 'SERVICE_UNAVAILABLE', message: 'Database is not reachable' },
    });
  }
});
