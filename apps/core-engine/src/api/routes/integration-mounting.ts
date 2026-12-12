import { Express, Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { BaazarSyncClient } from '../../core/integration/baazarsync.client';
import { SyncService } from '../../core/integration/sync.service';
import { validateExternalServiceUrl } from '../../core/integration/url-guard';
import { createBaazarSyncRoutes } from './baazarsync.routes';
import { createSyncRoutes } from './sync.routes';

export interface BaazarSyncMountEnv {
  BAAZARSYNC_API_URL?: string;
  BAAZARSYNC_API_KEY?: string;
  BAAZARSYNC_BEARER_TOKEN?: string;
  BAAZARSYNC_TIMEOUT_MS?: string;
  NODE_ENV?: string;
}

export interface BaazarSyncMountResult {
  configured: boolean;
  baseUrl?: string;
}

function createUnconfiguredRouter(serviceName: string): Router {
  const router = Router();
  router.use((_req: Request, res: Response) => {
    res.status(503).json({
      ok: false,
      success: false,
      code: 'BAAZARSYNC_NOT_CONFIGURED',
      error: `${serviceName} is unavailable because BAAZARSYNC_API_URL is not configured.`,
    });
  });
  return router;
}

/**
 * Mounts /api/baazarsync and /api/sync routes behind an explicit configuration check.
 * - Never falls back to an unverified http://localhost:4000 default.
 * - Fails fast at startup if BAAZARSYNC_API_URL targets localhost in production.
 * - Returns HTTP 503 with a clear configuration error when BAAZARSYNC_API_URL is unset.
 */
export function mountBaazarSyncAndSyncRoutes(
  app: Express,
  prisma: PrismaClient,
  env: BaazarSyncMountEnv = process.env,
  clientOverride?: BaazarSyncClient,
): BaazarSyncMountResult {
  const rawUrl = (env.BAAZARSYNC_API_URL ?? '').trim();

  if (!rawUrl && !clientOverride) {
    app.use('/api/baazarsync', createUnconfiguredRouter('BaazarSync health'));
    app.use('/api/sync', createUnconfiguredRouter('BaazarSync sync'));
    return { configured: false };
  }

  let validatedUrl: string | undefined;
  if (rawUrl) {
    validatedUrl = validateExternalServiceUrl('BAAZARSYNC_API_URL', rawUrl, {
      nodeEnv: env.NODE_ENV,
    });
  }

  const client =
    clientOverride ??
    new BaazarSyncClient({
      baseUrl: validatedUrl!,
      apiKey: env.BAAZARSYNC_API_KEY || undefined,
      bearerToken: env.BAAZARSYNC_BEARER_TOKEN || undefined,
      timeoutMs: env.BAAZARSYNC_TIMEOUT_MS
        ? Number(env.BAAZARSYNC_TIMEOUT_MS)
        : 10_000,
    });

  const syncService = new SyncService(prisma, client);
  app.use('/api/baazarsync', createBaazarSyncRoutes(client));
  app.use('/api/sync', createSyncRoutes(syncService));

  return { configured: true, baseUrl: validatedUrl };
}
