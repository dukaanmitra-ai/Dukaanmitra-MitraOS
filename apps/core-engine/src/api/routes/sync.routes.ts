import { Router, Request, Response } from 'express';
import { SyncService } from '../../core/integration/sync.service';
import {
  CoreAuthenticatedRequest,
  CoreRole,
  requireCoreAuth,
  requireCoreRole,
} from '../middleware/auth.middleware';

const SYNC_RUN_ROLES: ReadonlySet<CoreRole> = new Set<CoreRole>([
  'super_admin',
  'finance',
  'operations',
  'owner',
  'manager',
]);

export function createSyncRoutes(syncService: SyncService): Router {
  const router = Router();

  router.post(
    '/run',
    requireCoreAuth,
    requireCoreRole(SYNC_RUN_ROLES),
    async (req: Request, res: Response) => {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const limit = Number(req.body?.limit ?? 100);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
        res.status(400).json({ success: false, error: 'limit must be an integer between 1 and 1000' });
        return;
      }

      const requestedStoreId =
        typeof req.body?.storeId === 'string' && req.body.storeId.trim()
          ? req.body.storeId.trim()
          : undefined;

      let targetStoreId: string | undefined;
      if (ctx.role === 'super_admin') {
        targetStoreId = requestedStoreId || ctx.storeId || ctx.shopId || undefined;
      } else {
        const allowedStore = (ctx.storeId || ctx.shopId || '').trim();
        if (!allowedStore) {
          res.status(403).json({
            success: false,
            error: 'Forbidden: authenticated context lacks a bound storeId.',
          });
          return;
        }
        if (requestedStoreId && requestedStoreId !== allowedStore) {
          res.status(403).json({
            success: false,
            error: 'Forbidden: cross-tenant sync access denied.',
          });
          return;
        }
        targetStoreId = allowedStore;
      }

      try {
        const result = await syncService.syncRecentData(limit, targetStoreId, {
          uid: ctx.uid,
          role: ctx.role,
        });
        res.status(result.errors.length ? 207 : 200).json({
          success: true,
          storeId: targetStoreId ?? null,
          ...result,
        });
      } catch (error) {
        res.status(500).json({
          success: false,
          error: error instanceof Error ? error.message : 'Sync failed',
        });
      }
    },
  );

  return router;
}
