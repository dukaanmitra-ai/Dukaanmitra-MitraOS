import { Router, Request, Response } from 'express';
import { z } from 'zod';
import {
  CoreAuthenticatedRequest,
  requireCoreAuth,
} from '../middleware/auth.middleware';
import {
  LoopAuthorizationError,
  LoopNotFoundError,
  LoopOrchestratorService,
  LoopValidationError,
} from '../../core/loops/loop-orchestrator.service';

const CreateLoopSchema = z.object({
  name: z.string().min(2).max(120),
  description: z.string().max(500).optional(),
  roleScope: z.enum(['super_admin', 'sales_rep', 'delivery_lead', 'finance', 'client']),
  domain: z.enum(['finance', 'merchant', 'growth', 'delivery', 'platform']).optional(),
  storeId: z.string().nullable().optional(),
  cronExpression: z.string().min(5).max(80),
  scheduleLabel: z.string().max(80).optional(),
  timezone: z.string().max(64).optional(),
  webhookUrl: z.string().url(),
  webhookTargetName: z.string().max(120).optional(),
  allowedHosts: z.array(z.string()).optional(),
  promptTemplate: z.string().max(4000).optional(),
  guardrailPolicy: z.string().max(300).optional(),
  requiresApproval: z.boolean().optional(),
  allowDirectConsumerMutation: z.boolean().optional(),
  metadata: z.record(z.unknown()).optional(),
});

const UpdateLoopSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  description: z.string().max(500).optional(),
  cronExpression: z.string().min(5).max(80).optional(),
  scheduleLabel: z.string().max(80).optional(),
  timezone: z.string().max(64).optional(),
  promptTemplate: z.string().max(4000).optional(),
  guardrailPolicy: z.string().max(300).optional(),
  requiresApproval: z.boolean().optional(),
  metadata: z.record(z.unknown()).optional(),
});

const TriggerLoopSchema = z.object({
  triggerType: z.enum(['MANUAL', 'SCHEDULED', 'MCP']).optional(),
  idempotencyKey: z.string().min(8).max(128).optional(),
  executionWindowKey: z.string().max(128).optional(),
  payload: z.record(z.unknown()).optional(),
  approvalId: z.string().optional(),
  requestedAction: z.string().optional(),
});

function handleLoopError(res: Response, err: unknown) {
  if (err instanceof LoopAuthorizationError) {
    res.status(403).json({ success: false, error: err.message });
    return;
  }
  if (err instanceof LoopNotFoundError) {
    res.status(404).json({ success: false, error: err.message });
    return;
  }
  if (err instanceof LoopValidationError) {
    res.status(400).json({ success: false, error: err.message });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({
      success: false,
      error: 'Validation failed',
      details: err.issues,
    });
    return;
  }
  res.status(500).json({
    success: false,
    error: err instanceof Error ? err.message : 'Internal server error',
  });
}

export function createLoopsRoutes(orchestrator: LoopOrchestratorService): Router {
  const router = Router();

  // Signed n8n completion callback endpoint (uses HMAC-SHA256 webhook verification)
  router.post('/callbacks/n8n', async (req: Request, res: Response) => {
    try {
      const rawBuf = (req as CoreAuthenticatedRequest).rawBody;
      const rawBody = rawBuf ? rawBuf.toString('utf8') : JSON.stringify(req.body ?? {});
      const result = await orchestrator.handleN8nCallback({
        rawBody,
        signatureHeader: req.header('x-dukaanmitra-signature'),
        timestampHeader: req.header('x-dukaanmitra-timestamp'),
        body: req.body || {},
      });

      if (!result.ok) {
        res.status(result.statusCode).json({ success: false, error: result.error });
        return;
      }

      res.json({ success: true, run: result.run });
    } catch (err) {
      handleLoopError(res, err);
    }
  });

  // All operator/merchant endpoints require verified server-signed 5-tier RBAC context
  router.use(requireCoreAuth);

  router.get('/', async (req: Request, res: Response) => {
    try {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const loops = await orchestrator.listLoops(ctx, {
        domain: typeof req.query.domain === 'string' ? req.query.domain : undefined,
        roleScope: typeof req.query.roleScope === 'string' ? req.query.roleScope : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        storeId: typeof req.query.storeId === 'string' ? req.query.storeId : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
      });
      res.json({ success: true, loops });
    } catch (err) {
      handleLoopError(res, err);
    }
  });

  router.post('/', async (req: Request, res: Response) => {
    try {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const parsed = CreateLoopSchema.parse(req.body);
      const loop = await orchestrator.createLoop(ctx, parsed);
      res.status(201).json({ success: true, loop });
    } catch (err) {
      handleLoopError(res, err);
    }
  });

  router.get('/:id', async (req: Request, res: Response) => {
    try {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const loop = await orchestrator.getLoopById(ctx, req.params.id);
      res.json({ success: true, loop });
    } catch (err) {
      handleLoopError(res, err);
    }
  });

  router.patch('/:id', async (req: Request, res: Response) => {
    try {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const parsed = UpdateLoopSchema.parse(req.body);
      const loop = await orchestrator.updateLoop(ctx, req.params.id, parsed);
      res.json({ success: true, loop });
    } catch (err) {
      handleLoopError(res, err);
    }
  });

  router.post('/:id/trigger', async (req: Request, res: Response) => {
    try {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const parsed = TriggerLoopSchema.parse(req.body ?? {});
      const run = await orchestrator.triggerLoop(ctx, req.params.id, parsed);
      const statusCode = run.status === 'BLOCKED_BY_GUARDRAIL' ? 422 : 202;
      res.status(statusCode).json({ success: run.status !== 'BLOCKED_BY_GUARDRAIL', run });
    } catch (err) {
      handleLoopError(res, err);
    }
  });

  router.post('/:id/pause', async (req: Request, res: Response) => {
    try {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
      const loop = await orchestrator.pauseLoop(ctx, req.params.id, reason);
      res.json({ success: true, loop });
    } catch (err) {
      handleLoopError(res, err);
    }
  });

  router.post('/:id/resume', async (req: Request, res: Response) => {
    try {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const loop = await orchestrator.resumeLoop(ctx, req.params.id);
      res.json({ success: true, loop });
    } catch (err) {
      handleLoopError(res, err);
    }
  });

  router.get('/:id/runs', async (req: Request, res: Response) => {
    try {
      const ctx = (req as CoreAuthenticatedRequest).coreAuth!;
      const limit = req.query.limit ? Number(req.query.limit) : 25;
      const runs = await orchestrator.listRuns(ctx, req.params.id, Number.isFinite(limit) ? limit : 25);
      res.json({ success: true, runs });
    } catch (err) {
      handleLoopError(res, err);
    }
  });

  return router;
}
