import type { ZoomMode } from '@prisma/client';
import { env, isTest } from '../../../config/env';
import { AppError } from '../../../shared/errors/AppError';
import { simulatedZoom } from './zoom.simulated';
import { ZoomS2SDriver } from './zoom.s2s';
import { testZoom } from './zoom.test-driver';
import type { ZoomDriver } from './zoom.driver';

export { ZoomError, type ZoomDriver, type ZoomMeetingInput, type ZoomMeetingRef } from './zoom.driver';
export { testZoom } from './zoom.test-driver';

const VARS = ['ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET', 'ZOOM_SDK_KEY', 'ZOOM_SDK_SECRET'] as const;
export const ZOOM_NOT_CONFIGURED = 'Zoom is not configured. Please try again later.';

/** The mode new meetings use: TEST in tests, ZOOM when all five ZOOM_* variables are set, SIMULATED otherwise. */
export function zoomConfig(): { mode: ZoomMode; configured: boolean; missing: string[] } {
  const missing = VARS.filter((v) => !env[v]);
  const configured = missing.length === 0;
  return { mode: isTest ? 'TEST' : configured ? 'ZOOM' : 'SIMULATED', configured, missing: [...missing] };
}

let real: ZoomS2SDriver | null = null;

/**
 * The driver of a mode. New meetings use zoomConfig().mode; update / delete / join use the meeting's stored mode.
 * SIMULATED and TEST are always available; a ZOOM meeting while the credentials are missing → 503.
 */
export function driverFor(mode: ZoomMode): ZoomDriver {
  if (mode === 'TEST') return testZoom;
  if (mode === 'SIMULATED') return simulatedZoom;
  if (!zoomConfig().configured) throw new AppError(503, 'THIRD_PARTY_ERROR', ZOOM_NOT_CONFIGURED);
  real ??= new ZoomS2SDriver({
    accountId: env.ZOOM_ACCOUNT_ID,
    clientId: env.ZOOM_CLIENT_ID,
    clientSecret: env.ZOOM_CLIENT_SECRET,
    sdkKey: env.ZOOM_SDK_KEY,
    sdkSecret: env.ZOOM_SDK_SECRET,
  });
  return real;
}
