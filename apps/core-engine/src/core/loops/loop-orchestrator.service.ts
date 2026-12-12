import { PrismaClient } from '@prisma/client';
import Queue from 'bull';
import { BaseEvent } from '../events/types';
import { EventRouter } from '../events/event-router';
import {
  N8nWebhookClient,
  computeDeterministicIdempotencyKey,
} from '../integration/n8n-webhook.client';
import {
  CoreAuthContext,
  LoopRole,
  normalizeToLoopRole,
} from '../../api/middleware/auth.middleware';

export type LoopDomain = 'finance' | 'merchant' | 'growth' | 'delivery' | 'platform';

const ROLE_TO_ALLOWED_DOMAINS: Record<LoopRole, LoopDomain[]> = {
  super_admin: ['finance', 'merchant', 'growth', 'delivery', 'platform'],
  finance: ['finance'],
  client: ['merchant'],
  sales_rep: ['growth'],
  delivery_lead: ['delivery'],
};

const ROLE_TO_DEFAULT_DOMAIN: Record<LoopRole, LoopDomain> = {
  super_admin: 'platform',
  finance: 'finance',
  client: 'merchant',
  sales_rep: 'growth',
  delivery_lead: 'delivery',
};

const BLOCKED_CONSUMER_MUTATION_ACTIONS = new Set([
  'direct_whatsapp_broadcast',
  'storefront_price_change',
  'direct_consumer_mutation',
  'bulk_whatsapp_blast',
  'auto_price_override',
]);

export class LoopAuthorizationError extends Error {
  public readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'LoopAuthorizationError';
  }
}

export class LoopValidationError extends Error {
  public readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'LoopValidationError';
  }
}

export class LoopNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = 'LoopNotFoundError';
  }
}

export interface CreateLoopInput {
  name: string;
  description?: string;
  roleScope: LoopRole;
  domain?: LoopDomain;
  storeId?: string | null;
  cronExpression: string;
  scheduleLabel?: string;
  timezone?: string;
  webhookUrl: string;
  webhookTargetName?: string;
  allowedHosts?: string[];
  promptTemplate?: string;
  guardrailPolicy?: string;
  requiresApproval?: boolean;
  allowDirectConsumerMutation?: boolean;
  metadata?: Record<string, unknown>;
}

export interface UpdateLoopInput {
  name?: string;
  description?: string;
  cronExpression?: string;
  scheduleLabel?: string;
  timezone?: string;
  promptTemplate?: string;
  guardrailPolicy?: string;
  requiresApproval?: boolean;
  metadata?: Record<string, unknown>;
}

export interface TriggerLoopInput {
  triggerType?: 'MANUAL' | 'SCHEDULED' | 'MCP';
  idempotencyKey?: string;
  executionWindowKey?: string;
  payload?: Record<string, unknown>;
  approvalId?: string;
  requestedAction?: string;
}

export interface ListLoopsFilter {
  domain?: string;
  roleScope?: string;
  status?: string;
  storeId?: string;
  search?: string;
}

export function evaluateLoopGuardrail(input: {
  allowDirectConsumerMutation?: boolean;
  requiresApproval?: boolean;
  requestedAction?: string;
  payload?: Record<string, unknown>;
  approvalId?: string;
}): { allowed: true } | { allowed: false; reason: string } {
  const action = String(
    input.requestedAction ||
      input.payload?.action ||
      input.payload?.mutationType ||
      '',
  )
    .trim()
    .toLowerCase();

  const payloadDirectMutation = Boolean(
    input.payload?.directConsumerMutation || input.payload?.bypassApproval,
  );

  const isConsumerMutation =
    Boolean(input.allowDirectConsumerMutation) ||
    payloadDirectMutation ||
    BLOCKED_CONSUMER_MUTATION_ACTIONS.has(action);

  if (isConsumerMutation) {
    const hasApproval =
      typeof input.approvalId === 'string' && input.approvalId.trim().length > 0;
    if (!hasApproval) {
      return {
        allowed: false,
        reason:
          'Blocked by guardrail: unvalidated external consumer-channel mutations require maker-checker approval.',
      };
    }
  }

  return { allowed: true };
}

export class LoopOrchestratorService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly eventRouter: EventRouter,
    private readonly n8nClient: N8nWebhookClient,
  ) {}

  private async logAudit(entry: {
    loopId?: string | null;
    storeId?: string | null;
    actorUid: string;
    actorRole: string;
    action: string;
    allowed: boolean;
    reason?: string;
    metadata?: Record<string, unknown>;
  }) {
    try {
      await this.prisma.loopAuditLog.create({
        data: {
          loopId: entry.loopId ?? null,
          storeId: entry.storeId ?? null,
          actorUid: entry.actorUid,
          actorRole: entry.actorRole,
          action: entry.action,
          allowed: entry.allowed,
          reason: entry.reason ?? null,
          metadata: (entry.metadata ?? undefined) as any,
        },
      });
    } catch (err) {
      console.error('[LoopOrchestrator] Failed to write LoopAuditLog:', err);
    }
  }

  /**
   * Enforces server-side 5-tier RBAC and tenant isolation.
   * Logs a DENIED audit entry before throwing LoopAuthorizationError (HTTP 403).
   */
  async assertAuthorized(
    ctx: CoreAuthContext,
    target: {
      loopId?: string | null;
      roleScope: string;
      domain: string;
      storeId?: string | null;
    },
    attemptedAction: string,
  ): Promise<void> {
    const loopRole = normalizeToLoopRole(ctx.role);
    const allowedDomains = ROLE_TO_ALLOWED_DOMAINS[loopRole] || [];

    if (loopRole === 'super_admin') {
      return;
    }

    const domainMatches = allowedDomains.includes(target.domain as LoopDomain);
    const roleScopeMatches = target.roleScope === loopRole;

    if (!domainMatches || !roleScopeMatches) {
      const reason = `Role '${loopRole}' is not permitted to ${attemptedAction.toLowerCase()} loops in domain '${target.domain}' (scope '${target.roleScope}').`;
      await this.logAudit({
        loopId: target.loopId,
        storeId: target.storeId ?? ctx.storeId,
        actorUid: ctx.uid,
        actorRole: loopRole,
        action: 'DENIED',
        allowed: false,
        reason,
        metadata: { attemptedAction, targetDomain: target.domain, targetRoleScope: target.roleScope },
      });
      throw new LoopAuthorizationError(reason);
    }

    // Strict tenant isolation for client (Merchant) role
    if (loopRole === 'client') {
      const callerStoreId = ctx.storeId || ctx.shopId;
      if (!callerStoreId || !target.storeId || callerStoreId !== target.storeId) {
        const reason = `Tenant isolation violation: client '${ctx.uid}' cannot ${attemptedAction.toLowerCase()} loop for store '${target.storeId ?? 'global'}'.`;
        await this.logAudit({
          loopId: target.loopId,
          storeId: target.storeId ?? callerStoreId,
          actorUid: ctx.uid,
          actorRole: loopRole,
          action: 'DENIED',
          allowed: false,
          reason,
          metadata: { attemptedAction, callerStoreId, targetStoreId: target.storeId },
        });
        throw new LoopAuthorizationError(reason);
      }
    }
  }

  async listLoops(ctx: CoreAuthContext, filter: ListLoopsFilter = {}) {
    const loopRole = normalizeToLoopRole(ctx.role);
    const where: Record<string, unknown> = {};

    if (loopRole !== 'super_admin') {
      where.roleScope = loopRole;
      where.domain = { in: ROLE_TO_ALLOWED_DOMAINS[loopRole] };
      if (loopRole === 'client') {
        const callerStoreId = ctx.storeId || ctx.shopId;
        if (!callerStoreId) return [];
        where.storeId = callerStoreId;
      }
    } else {
      if (filter.domain && filter.domain !== 'all') {
        where.domain = filter.domain;
      }
      if (filter.roleScope && filter.roleScope !== 'all') {
        where.roleScope = filter.roleScope;
      }
      if (filter.storeId) {
        where.storeId = filter.storeId;
      }
    }

    if (filter.status && filter.status !== 'all') {
      where.status = filter.status.toUpperCase();
    }

    const loops = await this.prisma.operationalLoop.findMany({
      where: where as any,
      include: {
        webhookTarget: true,
        runs: {
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (filter.search && filter.search.trim()) {
      const q = filter.search.trim().toLowerCase();
      return loops.filter(
        (l: any) =>
          l.name.toLowerCase().includes(q) ||
          (l.description || '').toLowerCase().includes(q) ||
          l.roleScope.toLowerCase().includes(q) ||
          l.domain.toLowerCase().includes(q),
      );
    }

    return loops;
  }

  async getLoopById(ctx: CoreAuthContext, loopId: string) {
    const loop = await this.prisma.operationalLoop.findUnique({
      where: { id: loopId },
      include: {
        webhookTarget: true,
        runs: {
          orderBy: { createdAt: 'desc' },
          take: 20,
        },
        auditLogs: {
          orderBy: { createdAt: 'desc' },
          take: 20,
        },
      },
    });

    if (!loop) {
      throw new LoopNotFoundError(`Operational loop '${loopId}' not found.`);
    }

    await this.assertAuthorized(ctx, loop, 'READ');
    return loop;
  }

  async createLoop(ctx: CoreAuthContext, input: CreateLoopInput) {
    const domain = input.domain || ROLE_TO_DEFAULT_DOMAIN[input.roleScope];
    const effectiveStoreId =
      normalizeToLoopRole(ctx.role) === 'client'
        ? ctx.storeId || ctx.shopId || input.storeId || null
        : input.storeId ?? null;

    await this.assertAuthorized(
      ctx,
      {
        roleScope: input.roleScope,
        domain,
        storeId: effectiveStoreId,
      },
      'CREATE',
    );

    if (input.allowDirectConsumerMutation) {
      const guardrail = evaluateLoopGuardrail({
        allowDirectConsumerMutation: true,
        requiresApproval: input.requiresApproval,
      });
      if (!guardrail.allowed) {
        await this.logAudit({
          storeId: effectiveStoreId,
          actorUid: ctx.uid,
          actorRole: normalizeToLoopRole(ctx.role),
          action: 'DENIED',
          allowed: false,
          reason: guardrail.reason,
        });
        throw new LoopValidationError(guardrail.reason);
      }
    }

    const urlValidation = this.n8nClient.validateUrl(
      input.webhookUrl,
      input.allowedHosts,
    );
    if (!urlValidation.valid) {
      throw new LoopValidationError(urlValidation.error);
    }

    const webhookTarget = await this.prisma.n8nWebhookTarget.create({
      data: {
        storeId: effectiveStoreId,
        name: input.webhookTargetName || `${input.name} Target`,
        url: urlValidation.url.toString(),
        host: urlValidation.url.host,
        allowedHosts: input.allowedHosts || [urlValidation.url.hostname],
        isActive: true,
      },
    });

    const created = await this.prisma.operationalLoop.create({
      data: {
        storeId: effectiveStoreId,
        name: input.name,
        description: input.description ?? null,
        roleScope: input.roleScope,
        domain,
        cronExpression: input.cronExpression,
        scheduleLabel: input.scheduleLabel || input.cronExpression,
        timezone: input.timezone || 'Asia/Kolkata',
        status: 'ACTIVE',
        promptTemplate: input.promptTemplate ?? null,
        guardrailPolicy:
          input.guardrailPolicy || 'Draft-only, no direct consumer mutations',
        requiresApproval: input.requiresApproval ?? true,
        allowDirectConsumerMutation: false,
        webhookTargetId: webhookTarget.id,
        metadata: (input.metadata ?? undefined) as any,
        createdBy: ctx.uid,
      },
      include: {
        webhookTarget: true,
        runs: true,
      },
    });

    const repeatKey = await this.eventRouter.scheduleRepeatableLoop(
      created.id,
      created.cronExpression,
      {
        storeId: created.storeId,
        roleScope: created.roleScope,
        domain: created.domain,
      },
      created.timezone,
    );

    const updated = await this.prisma.operationalLoop.update({
      where: { id: created.id },
      data: { bullRepeatKey: repeatKey },
      include: {
        webhookTarget: true,
        runs: true,
      },
    });

    await this.logAudit({
      loopId: updated.id,
      storeId: updated.storeId,
      actorUid: ctx.uid,
      actorRole: normalizeToLoopRole(ctx.role),
      action: 'CREATE',
      allowed: true,
      metadata: {
        cronExpression: updated.cronExpression,
        webhookHost: webhookTarget.host,
        bullRepeatKey: repeatKey,
      },
    });

    return updated;
  }

  async updateLoop(ctx: CoreAuthContext, loopId: string, input: UpdateLoopInput) {
    const existing = await this.prisma.operationalLoop.findUnique({
      where: { id: loopId },
      include: { webhookTarget: true },
    });
    if (!existing) {
      throw new LoopNotFoundError(`Operational loop '${loopId}' not found.`);
    }

    await this.assertAuthorized(ctx, existing, 'UPDATE');

    let nextRepeatKey = existing.bullRepeatKey;
    if (input.cronExpression && input.cronExpression !== existing.cronExpression && existing.status === 'ACTIVE') {
      await this.eventRouter.removeRepeatableLoop(existing.id, existing.bullRepeatKey);
      nextRepeatKey = await this.eventRouter.scheduleRepeatableLoop(
        existing.id,
        input.cronExpression,
        { storeId: existing.storeId, roleScope: existing.roleScope, domain: existing.domain },
        input.timezone || existing.timezone,
      );
    }

    const updated = await this.prisma.operationalLoop.update({
      where: { id: loopId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.cronExpression !== undefined ? { cronExpression: input.cronExpression } : {}),
        ...(input.scheduleLabel !== undefined ? { scheduleLabel: input.scheduleLabel } : {}),
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        ...(input.promptTemplate !== undefined ? { promptTemplate: input.promptTemplate } : {}),
        ...(input.guardrailPolicy !== undefined ? { guardrailPolicy: input.guardrailPolicy } : {}),
        ...(input.requiresApproval !== undefined ? { requiresApproval: input.requiresApproval } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata as any } : {}),
        bullRepeatKey: nextRepeatKey,
      },
      include: { webhookTarget: true, runs: { orderBy: { createdAt: 'desc' }, take: 5 } },
    });

    await this.logAudit({
      loopId: updated.id,
      storeId: updated.storeId,
      actorUid: ctx.uid,
      actorRole: normalizeToLoopRole(ctx.role),
      action: 'UPDATE',
      allowed: true,
    });

    return updated;
  }

  async pauseLoop(ctx: CoreAuthContext, loopId: string, reason?: string) {
    const loop = await this.prisma.operationalLoop.findUnique({
      where: { id: loopId },
      include: { webhookTarget: true },
    });
    if (!loop) {
      throw new LoopNotFoundError(`Operational loop '${loopId}' not found.`);
    }

    await this.assertAuthorized(ctx, loop, 'PAUSE');

    const pausedAt = new Date();
    // Immediately remove repeatable schedule from Bull / in-memory queue
    await this.eventRouter.removeRepeatableLoop(loop.id, loop.bullRepeatKey);

    const updated = await this.prisma.operationalLoop.update({
      where: { id: loop.id },
      data: {
        status: 'PAUSED',
        pausedAt,
        bullRepeatKey: null,
      },
      include: {
        webhookTarget: true,
        runs: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
    });

    await this.logAudit({
      loopId: loop.id,
      storeId: loop.storeId,
      actorUid: ctx.uid,
      actorRole: normalizeToLoopRole(ctx.role),
      action: 'PAUSE',
      allowed: true,
      reason: reason || 'Paused by operator',
      metadata: { pausedAt: pausedAt.toISOString(), previousRepeatKey: loop.bullRepeatKey },
    });

    return updated;
  }

  async resumeLoop(ctx: CoreAuthContext, loopId: string) {
    const loop = await this.prisma.operationalLoop.findUnique({
      where: { id: loopId },
      include: { webhookTarget: true },
    });
    if (!loop) {
      throw new LoopNotFoundError(`Operational loop '${loopId}' not found.`);
    }

    await this.assertAuthorized(ctx, loop, 'RESUME');

    const repeatKey = await this.eventRouter.scheduleRepeatableLoop(
      loop.id,
      loop.cronExpression,
      {
        storeId: loop.storeId,
        roleScope: loop.roleScope,
        domain: loop.domain,
      },
      loop.timezone,
    );

    const updated = await this.prisma.operationalLoop.update({
      where: { id: loop.id },
      data: {
        status: 'ACTIVE',
        pausedAt: null,
        bullRepeatKey: repeatKey,
      },
      include: {
        webhookTarget: true,
        runs: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
    });

    await this.logAudit({
      loopId: loop.id,
      storeId: loop.storeId,
      actorUid: ctx.uid,
      actorRole: normalizeToLoopRole(ctx.role),
      action: 'RESUME',
      allowed: true,
      metadata: { bullRepeatKey: repeatKey },
    });

    return updated;
  }

  async triggerLoop(ctx: CoreAuthContext, loopId: string, input: TriggerLoopInput = {}) {
    const loop = await this.prisma.operationalLoop.findUnique({
      where: { id: loopId },
      include: { webhookTarget: true },
    });
    if (!loop) {
      throw new LoopNotFoundError(`Operational loop '${loopId}' not found.`);
    }

    await this.assertAuthorized(ctx, loop, 'TRIGGER');

    return this.executeLoopRun(loop, {
      triggerType: input.triggerType || 'MANUAL',
      triggeredBy: ctx.uid,
      actorRole: normalizeToLoopRole(ctx.role),
      idempotencyKey: input.idempotencyKey,
      executionWindowKey: input.executionWindowKey,
      payload: input.payload || {},
      approvalId: input.approvalId,
      requestedAction: input.requestedAction,
      enqueuedAt: new Date(),
    });
  }

  async listRuns(ctx: CoreAuthContext, loopId: string, limit = 25) {
    const loop = await this.prisma.operationalLoop.findUnique({
      where: { id: loopId },
    });
    if (!loop) {
      throw new LoopNotFoundError(`Operational loop '${loopId}' not found.`);
    }

    await this.assertAuthorized(ctx, loop, 'READ');

    return this.prisma.loopRun.findMany({
      where: { loopId },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  async processQueuedJob(job: Queue.Job<BaseEvent>): Promise<void> {
    const payload = (job.data?.payload || {}) as Record<string, unknown>;
    const loopId = String(payload.loopId || '');
    if (!loopId) return;

    const loop = await this.prisma.operationalLoop.findUnique({
      where: { id: loopId },
      include: { webhookTarget: true },
    });
    if (!loop) return;

    const scheduledAt = payload.scheduledAt
      ? new Date(String(payload.scheduledAt))
      : new Date();

    const windowMinute = Math.floor(scheduledAt.getTime() / 60000);
    await this.executeLoopRun(loop, {
      triggerType: (payload.triggerType as 'SCHEDULED' | 'MANUAL' | 'MCP') || 'SCHEDULED',
      triggeredBy: String(payload.triggeredBy || 'scheduler'),
      actorRole: 'system',
      executionWindowKey: `sched:${windowMinute}`,
      payload,
      enqueuedAt: scheduledAt,
    });
  }

  async executeLoopRun(
    loop: any,
    options: {
      triggerType: 'SCHEDULED' | 'MANUAL' | 'MCP';
      triggeredBy: string;
      actorRole: string;
      idempotencyKey?: string;
      executionWindowKey?: string;
      payload: Record<string, unknown>;
      approvalId?: string;
      requestedAction?: string;
      enqueuedAt: Date;
    },
  ) {
    const startedAt = new Date();
    const windowKey =
      options.executionWindowKey ||
      `${options.triggerType}:${Math.floor(startedAt.getTime() / 1000)}:${options.triggeredBy}`;
    const idempotencyKey =
      options.idempotencyKey ||
      computeDeterministicIdempotencyKey(loop.id, windowKey);

    // Idempotency deduplication check
    const existingRun = await this.prisma.loopRun.findUnique({
      where: { idempotencyKey },
    });
    if (existingRun) {
      return existingRun;
    }

    // Reject queued scheduled runs if loop is paused or started after pause timestamp
    if (
      options.triggerType === 'SCHEDULED' &&
      (loop.status === 'PAUSED' ||
        (loop.pausedAt && startedAt.getTime() >= new Date(loop.pausedAt).getTime()))
    ) {
      const cancelled = await this.prisma.loopRun.create({
        data: {
          loopId: loop.id,
          idempotencyKey,
          triggerType: options.triggerType,
          triggeredBy: options.triggeredBy,
          status: 'CANCELLED',
          durationMs: 0,
          errorMessage: 'Execution cancelled because loop is paused.',
          startedAt,
          completedAt: new Date(),
        },
      });
      return cancelled;
    }

    // Guardrail check: reject unvalidated external consumer-channel mutations
    const guardrail = evaluateLoopGuardrail({
      allowDirectConsumerMutation: loop.allowDirectConsumerMutation,
      requiresApproval: loop.requiresApproval,
      requestedAction: options.requestedAction,
      payload: options.payload,
      approvalId: options.approvalId,
    });

    if (!guardrail.allowed) {
      const blocked = await this.prisma.loopRun.create({
        data: {
          loopId: loop.id,
          idempotencyKey,
          triggerType: options.triggerType,
          triggeredBy: options.triggeredBy,
          status: 'BLOCKED_BY_GUARDRAIL',
          durationMs: Date.now() - startedAt.getTime(),
          requestPayload: options.payload as any,
          guardrailReason: guardrail.reason,
          startedAt,
          completedAt: new Date(),
        },
      });

      await this.logAudit({
        loopId: loop.id,
        storeId: loop.storeId,
        actorUid: options.triggeredBy,
        actorRole: options.actorRole,
        action: 'DENIED',
        allowed: false,
        reason: guardrail.reason,
        metadata: { runId: blocked.id, idempotencyKey },
      });

      return blocked;
    }

    const run = await this.prisma.loopRun.create({
      data: {
        loopId: loop.id,
        idempotencyKey,
        triggerType: options.triggerType,
        triggeredBy: options.triggeredBy,
        status: 'RUNNING',
        requestPayload: options.payload as any,
        startedAt,
      },
    });

    try {
      let responsePayload: unknown = { mode: 'dry_run' };
      let finalStatus: 'COMPLETED' | 'FAILED' = 'COMPLETED';
      let errorMessage: string | null = null;

      if (loop.webhookTarget?.url) {
        const dispatchRes = await this.n8nClient.dispatch({
          url: loop.webhookTarget.url,
          loopId: loop.id,
          runId: run.id,
          idempotencyKey,
          workspaceAllowedHosts: loop.webhookTarget.allowedHosts,
          payload: {
            loopName: loop.name,
            domain: loop.domain,
            roleScope: loop.roleScope,
            storeId: loop.storeId,
            guardrailPolicy: loop.guardrailPolicy,
            requiresApproval: loop.requiresApproval,
            promptTemplate: loop.promptTemplate,
            ...options.payload,
          },
        });

        responsePayload = {
          status: dispatchRes.status,
          signature: dispatchRes.signature,
          timestamp: dispatchRes.timestamp,
          idempotencyKey: dispatchRes.idempotencyKey,
          body: dispatchRes.responseBody ?? null,
        };

        if (!dispatchRes.ok) {
          finalStatus = 'FAILED';
          errorMessage = dispatchRes.error || `Webhook failed with HTTP ${dispatchRes.status}`;
        }
      }

      const completedAt = new Date();
      const updatedRun = await this.prisma.loopRun.update({
        where: { id: run.id },
        data: {
          status: finalStatus,
          durationMs: completedAt.getTime() - startedAt.getTime(),
          responsePayload: responsePayload as any,
          errorMessage,
          completedAt,
        },
      });

      await this.prisma.operationalLoop.update({
        where: { id: loop.id },
        data: { lastRunAt: completedAt },
      });

      await this.logAudit({
        loopId: loop.id,
        storeId: loop.storeId,
        actorUid: options.triggeredBy,
        actorRole: options.actorRole,
        action: 'TRIGGER',
        allowed: true,
        metadata: { runId: run.id, idempotencyKey, status: finalStatus },
      });

      return updatedRun;
    } catch (err) {
      const completedAt = new Date();
      const message = err instanceof Error ? err.message : 'Unknown dispatch error';
      const failedRun = await this.prisma.loopRun.update({
        where: { id: run.id },
        data: {
          status: 'FAILED',
          durationMs: completedAt.getTime() - startedAt.getTime(),
          errorMessage: message,
          completedAt,
        },
      });
      return failedRun;
    }
  }

  async handleN8nCallback(params: {
    rawBody: string;
    signatureHeader?: string;
    timestampHeader?: string;
    body: {
      runId?: string;
      idempotencyKey?: string;
      status?: string;
      output?: Record<string, unknown>;
      error?: string;
    };
  }) {
    const verification = this.n8nClient.verifyCallback(
      params.rawBody,
      params.signatureHeader,
      params.timestampHeader,
    );

    if (!verification.valid) {
      await this.logAudit({
        actorUid: 'n8n-callback',
        actorRole: 'external_webhook',
        action: 'CALLBACK_REJECTED',
        allowed: false,
        reason: verification.reason || 'Invalid signature',
        metadata: {
          runId: params.body?.runId,
          idempotencyKey: params.body?.idempotencyKey,
        },
      });
      return { ok: false as const, statusCode: 401, error: verification.reason };
    }

    const run = params.body.runId
      ? await this.prisma.loopRun.findUnique({ where: { id: params.body.runId } })
      : params.body.idempotencyKey
        ? await this.prisma.loopRun.findUnique({
            where: { idempotencyKey: params.body.idempotencyKey },
          })
        : null;

    if (!run) {
      return { ok: false as const, statusCode: 404, error: 'Loop run not found.' };
    }

    const normalizedStatus =
      params.body.status?.toUpperCase() === 'FAILED' ? 'FAILED' : 'COMPLETED';
    const completedAt = new Date();
    const durationMs = run.startedAt
      ? completedAt.getTime() - new Date(run.startedAt).getTime()
      : run.durationMs;

    const updated = await this.prisma.loopRun.update({
      where: { id: run.id },
      data: {
        status: normalizedStatus,
        responsePayload: (params.body.output ?? run.responsePayload) as any,
        errorMessage: params.body.error ?? null,
        completedAt,
        durationMs,
      },
    });

    await this.logAudit({
      loopId: run.loopId,
      actorUid: 'n8n-callback',
      actorRole: 'external_webhook',
      action: 'CALLBACK_VERIFIED',
      allowed: true,
      metadata: { runId: run.id, status: normalizedStatus },
    });

    return { ok: true as const, run: updated };
  }
}
