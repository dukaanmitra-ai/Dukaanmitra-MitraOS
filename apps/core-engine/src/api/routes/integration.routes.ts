import { Router, Request, Response } from 'express';
import { EventRouter } from '../../core/events/event-router';
import { BaseEventSchema, EventSource } from '../../core/events/types';
import {
  CoreAuthenticatedRequest,
  CoreRole,
  requireCoreAuth,
  requireCoreRole,
} from '../middleware/auth.middleware';

const INTEGRATION_EVENT_ROLES: ReadonlySet<CoreRole> = new Set<CoreRole>([
  'super_admin',
  'finance',
  'operations',
  'owner',
  'manager',
]);

export function createIntegrationRoutes(eventRouter: EventRouter): Router {
  const router = Router();
  const seenIdempotencyKeys = new Set<string>();

  router.post(
    '/events',
    requireCoreAuth,
    requireCoreRole(INTEGRATION_EVENT_ROLES),
    async (req: Request, res: Response) => {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const bodyPayload =
        req.body && typeof req.body.payload === 'object' && req.body.payload !== null
          ? (req.body.payload as Record<string, unknown>)
          : {};
      const bodyMetadata =
        req.body && typeof req.body.metadata === 'object' && req.body.metadata !== null
          ? (req.body.metadata as Record<string, unknown>)
          : {};

      const requestedStoreId = String(
        bodyPayload.storeId ||
          bodyPayload.business_id ||
          bodyMetadata.storeId ||
          bodyMetadata.business_id ||
          '',
      ).trim();

      if (ctx.role !== 'super_admin') {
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
            error: 'Forbidden: cross-tenant event ingestion denied.',
          });
          return;
        }
      }

      const idempotencyKey = (
        req.header('x-idempotency-key') ||
        (typeof bodyMetadata.idempotency_key === 'string' ? bodyMetadata.idempotency_key : '') ||
        (typeof req.body?.id === 'string' ? req.body.id : '')
      ).trim();

      const scopedKey = idempotencyKey
        ? `${requestedStoreId || ctx.storeId || ctx.shopId || 'global'}:${idempotencyKey}`
        : '';

      if (scopedKey && seenIdempotencyKeys.has(scopedKey)) {
        res.status(202).json({ success: true, deduplicated: true });
        return;
      }

      try {
        const effectiveStoreId = requestedStoreId || ctx.storeId || ctx.shopId || undefined;
        const event = BaseEventSchema.parse({
          ...req.body,
          source: req.body?.source || EventSource.SYSTEM,
          payload: effectiveStoreId ? { ...bodyPayload, storeId: effectiveStoreId } : bodyPayload,
          metadata: {
            ...bodyMetadata,
            actor_id: ctx.uid,
            actor_role: ctx.role,
            ...(effectiveStoreId ? { storeId: effectiveStoreId } : {}),
            ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
          },
        });
        await eventRouter.route(event);
        if (scopedKey) {
          seenIdempotencyKeys.add(scopedKey);
        }
        res.status(202).json({ success: true, deduplicated: false });
      } catch (error) {
        res.status(400).json({
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    },
  );

  return router;
}
