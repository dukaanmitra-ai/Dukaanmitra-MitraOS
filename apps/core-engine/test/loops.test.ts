import assert from 'assert';
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import { EventRouter } from '../src/core/events/event-router';
import {
  N8nWebhookClient,
  computeDeterministicIdempotencyKey,
  signN8nPayload,
  validateN8nWebhookUrl,
} from '../src/core/integration/n8n-webhook.client';
import { LoopOrchestratorService } from '../src/core/loops/loop-orchestrator.service';
import { createLoopsRoutes } from '../src/api/routes/loops.routes';
import { signCoreAuthContext, CoreRole } from '../src/api/middleware/auth.middleware';

const TEST_INTERNAL_SECRET = 'test-core-internal-secret-32chars!!';
const TEST_WEBHOOK_SECRET = 'test-n8n-webhook-signing-secret-32!!';
process.env.CORE_ENGINE_INTERNAL_SECRET = TEST_INTERNAL_SECRET;

// Lightweight in-memory Prisma mock for OperationalLoop, N8nWebhookTarget, LoopRun, LoopAuditLog
function createMockPrisma() {
  const targets = new Map<string, any>();
  const loops = new Map<string, any>();
  const runs = new Map<string, any>();
  const audits: any[] = [];
  let seq = 1;
  const nextId = (prefix: string) => `${prefix}_${seq++}`;

  const hydrateLoop = (loop: any, include?: any) => {
    if (!loop) return null;
    const copy = { ...loop };
    if (include?.webhookTarget) {
      copy.webhookTarget = loop.webhookTargetId ? targets.get(loop.webhookTargetId) || null : null;
    }
    if (include?.runs) {
      copy.runs = Array.from(runs.values())
        .filter((r) => r.loopId === loop.id)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    }
    if (include?.auditLogs) {
      copy.auditLogs = audits
        .filter((a) => a.loopId === loop.id)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    }
    return copy;
  };

  return {
    _state: { targets, loops, runs, audits },
    n8nWebhookTarget: {
      create: async ({ data }: any) => {
        const record = { id: nextId('wh'), createdAt: new Date(), updatedAt: new Date(), ...data };
        targets.set(record.id, record);
        return record;
      },
    },
    operationalLoop: {
      create: async ({ data, include }: any) => {
        const record = {
          id: nextId('loop'),
          createdAt: new Date(),
          updatedAt: new Date(),
          pausedAt: null,
          lastRunAt: null,
          bullRepeatKey: null,
          ...data,
        };
        loops.set(record.id, record);
        return hydrateLoop(record, include);
      },
      findUnique: async ({ where, include }: any) => {
        const record = loops.get(where.id) || null;
        return hydrateLoop(record, include);
      },
      findMany: async ({ where, include }: any) => {
        let items = Array.from(loops.values());
        if (where) {
          items = items.filter((item) => {
            if (where.roleScope && item.roleScope !== where.roleScope) return false;
            if (where.storeId && item.storeId !== where.storeId) return false;
            if (where.status && item.status !== where.status) return false;
            if (where.domain) {
              if (typeof where.domain === 'string' && item.domain !== where.domain) return false;
              if (where.domain.in && !where.domain.in.includes(item.domain)) return false;
            }
            return true;
          });
        }
        return items.map((item) => hydrateLoop(item, include));
      },
      update: async ({ where, data, include }: any) => {
        const existing = loops.get(where.id);
        if (!existing) throw new Error('Not found');
        const updated = { ...existing, ...data, updatedAt: new Date() };
        loops.set(where.id, updated);
        return hydrateLoop(updated, include);
      },
    },
    loopRun: {
      create: async ({ data }: any) => {
        const record = { id: nextId('run'), createdAt: new Date(), ...data };
        runs.set(record.id, record);
        return record;
      },
      findUnique: async ({ where }: any) => {
        if (where.id) return runs.get(where.id) || null;
        if (where.idempotencyKey) {
          return (
            Array.from(runs.values()).find((r) => r.idempotencyKey === where.idempotencyKey) ||
            null
          );
        }
        return null;
      },
      findMany: async ({ where, take }: any) => {
        const list = Array.from(runs.values())
          .filter((r) => (!where?.loopId ? true : r.loopId === where.loopId))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return take ? list.slice(0, take) : list;
      },
      update: async ({ where, data }: any) => {
        const existing = runs.get(where.id);
        if (!existing) throw new Error('Run not found');
        const updated = { ...existing, ...data };
        runs.set(where.id, updated);
        return updated;
      },
    },
    loopAuditLog: {
      create: async ({ data }: any) => {
        const record = { id: nextId('aud'), createdAt: new Date(), ...data };
        audits.push(record);
        return record;
      },
    },
  };
}

function authHeaders(uid: string, role: CoreRole, storeId?: string) {
  const { encodedContext, signature } = signCoreAuthContext(
    { uid, role, storeId: storeId ?? null },
    TEST_INTERNAL_SECRET,
  );
  return {
    'Content-Type': 'application/json',
    'x-core-auth-context': encodedContext,
    'x-core-auth-signature': signature,
  };
}

async function runTests() {
  console.log('🧪 Starting Operational Loop Orchestrator & Signed n8n Bridge Tests...\n');

  // 1. SSRF & HTTPS URL validation tests
  assert.strictEqual(validateN8nWebhookUrl('http://hooks.n8n.dukaanops.in/test').valid, false, 'HTTP must be rejected');
  assert.strictEqual(validateN8nWebhookUrl('https://localhost/hook').valid, false, 'localhost must be rejected');
  assert.strictEqual(validateN8nWebhookUrl('https://127.0.0.1/hook').valid, false, 'loopback IP must be rejected');
  assert.strictEqual(validateN8nWebhookUrl('https://169.254.169.254/latest/meta-data').valid, false, 'metadata IP must be rejected');
  assert.strictEqual(validateN8nWebhookUrl('https://evil.example.com/hook').valid, false, 'non-allowlisted host must be rejected');
  assert.strictEqual(validateN8nWebhookUrl('https://hooks.n8n.dukaanops.in/khata-recon').valid, true, 'allowlisted HTTPS host must pass');
  console.log('✓ 1. HTTPS + workspace allowlist SSRF guard verified');

  // 2. Deterministic idempotency key test
  const keyA = computeDeterministicIdempotencyKey('loop_1', 'sched:2026-12-11T21:00');
  const keyB = computeDeterministicIdempotencyKey('loop_1', 'sched:2026-12-11T21:00');
  const keyC = computeDeterministicIdempotencyKey('loop_1', 'sched:2026-12-12T21:00');
  assert.strictEqual(keyA, keyB, 'Same loop + window must produce identical idempotency key');
  assert.notStrictEqual(keyA, keyC, 'Different window must produce different idempotency key');
  console.log('✓ 2. Deterministic idempotency key generation verified');

  // Setup Express server with mock Prisma + in-memory EventRouter + stubbed axios post
  const mockPrisma = createMockPrisma();
  const mockEventStore = { save: async (e: any) => e, updateStatus: async () => {} } as any;
  const eventRouter = new EventRouter(mockEventStore, 'memory');

  const dispatchedRequests: Array<{ url: string; rawBody: string; headers: Record<string, string> }> = [];
  const fakeHttp = {
    post: async (url: string, rawBody: string, config: any) => {
      dispatchedRequests.push({ url, rawBody, headers: config.headers });
      return { status: 200, data: { accepted: true, workflowExecutionId: 'n8n_exec_42' } };
    },
  } as any;

  const n8nClient = new N8nWebhookClient(
    { signingSecret: TEST_WEBHOOK_SECRET, allowedHosts: ['hooks.n8n.dukaanops.in'] },
    fakeHttp,
  );
  const orchestrator = new LoopOrchestratorService(mockPrisma as any, eventRouter, n8nClient);

  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as any).rawBody = Buffer.from(buf);
      },
    }),
  );
  app.use('/api/loops', createLoopsRoutes(orchestrator));

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 3. Unauthenticated request rejected with 401
    const unauthRes = await fetch(`${baseUrl}/api/loops`);
    assert.strictEqual(unauthRes.status, 401, 'Unauthenticated request must return 401');
    console.log('✓ 3. Fail-closed auth middleware blocks unauthenticated requests (HTTP 401)');

    // 4. Finance operator creates and schedules a daily reconciliation loop
    const createFinanceRes = await fetch(`${baseUrl}/api/loops`, {
      method: 'POST',
      headers: authHeaders('u_fin_1', 'finance'),
      body: JSON.stringify({
        name: 'Hinglish Khata Daily Recon',
        roleScope: 'finance',
        domain: 'finance',
        cronExpression: '0 21 * * *',
        scheduleLabel: 'Daily 21:00 IST',
        webhookUrl: 'https://hooks.n8n.dukaanops.in/khata-recon',
        guardrailPolicy: 'Draft-only, no direct consumer mutations',
      }),
    });
    assert.strictEqual(createFinanceRes.status, 201);
    const { loop: financeLoop } = (await createFinanceRes.json()) as any;
    assert(financeLoop.bullRepeatKey, 'Loop must register a repeatable Bull job key');

    const loopQueue = eventRouter.getQueue('loop_orchestrator')!;
    const repeatableBeforePause = await loopQueue.getRepeatableJobs!();
    assert(
      repeatableBeforePause.some((j) => j.key === financeLoop.bullRepeatKey),
      'Repeatable job must exist in loop_orchestrator queue',
    );
    console.log('✓ 4. Finance loop created and repeatable schedule registered in loop_orchestrator');

    // 5. Client (Merchant) role attempting to trigger finance loop -> HTTP 403 + DENIED audit log
    const forbiddenClientRes = await fetch(`${baseUrl}/api/loops/${financeLoop.id}/trigger`, {
      method: 'POST',
      headers: authHeaders('u_client_1', 'client', 'store_alpha'),
      body: JSON.stringify({}),
    });
    assert.strictEqual(forbiddenClientRes.status, 403, 'Client triggering finance loop must return 403');
    const deniedAudits = mockPrisma._state.audits.filter(
      (a) => a.action === 'DENIED' && a.allowed === false && a.actorUid === 'u_client_1',
    );
    assert(deniedAudits.length >= 1, 'Denied RBAC attempt must write a LoopAuditLog record');
    console.log('✓ 5. Cross-domain RBAC violation returned HTTP 403 and wrote DENIED audit log');

    // 6. Finance operator manually triggers finance loop -> signed HMAC webhook + deterministic idempotency
    const triggerRes = await fetch(`${baseUrl}/api/loops/${financeLoop.id}/trigger`, {
      method: 'POST',
      headers: authHeaders('u_fin_1', 'finance'),
      body: JSON.stringify({
        executionWindowKey: 'manual-recon-2026-12-11',
        payload: { batchDate: '2026-12-11' },
      }),
    });
    assert.strictEqual(triggerRes.status, 202);
    const { run: firstRun } = (await triggerRes.json()) as any;
    assert.strictEqual(firstRun.status, 'COMPLETED');
    assert.strictEqual(dispatchedRequests.length, 1);

    const reqSent = dispatchedRequests[0];
    assert(reqSent.headers['X-DukaanMitra-Signature'].startsWith('sha256='));
    assert(reqSent.headers['X-DukaanMitra-Timestamp']);
    assert.strictEqual(reqSent.headers['X-Idempotency-Key'], firstRun.idempotencyKey);

    // Retry with identical window key -> deduplicated, no second webhook dispatch
    const retryRes = await fetch(`${baseUrl}/api/loops/${financeLoop.id}/trigger`, {
      method: 'POST',
      headers: authHeaders('u_fin_1', 'finance'),
      body: JSON.stringify({
        executionWindowKey: 'manual-recon-2026-12-11',
        payload: { batchDate: '2026-12-11' },
      }),
    });
    assert.strictEqual(retryRes.status, 202);
    const { run: dedupRun } = (await retryRes.json()) as any;
    assert.strictEqual(dedupRun.id, firstRun.id, 'Duplicate idempotency key must return existing run');
    assert.strictEqual(dispatchedRequests.length, 1, 'Duplicate retry must not re-dispatch webhook');
    console.log('✓ 6. Signed HMAC-SHA256 outbound n8n dispatch & idempotency deduplication verified');

    // 7. Guardrail blocks unvalidated direct consumer-channel mutation without approval
    const guardrailRes = await fetch(`${baseUrl}/api/loops/${financeLoop.id}/trigger`, {
      method: 'POST',
      headers: authHeaders('u_fin_1', 'finance'),
      body: JSON.stringify({
        executionWindowKey: 'unsafe-broadcast-1',
        requestedAction: 'direct_whatsapp_broadcast',
        payload: { message: 'Unapproved blast' },
      }),
    });
    assert.strictEqual(guardrailRes.status, 422, 'Unapproved consumer mutation must be blocked (422)');
    const { run: blockedRun } = (await guardrailRes.json()) as any;
    assert.strictEqual(blockedRun.status, 'BLOCKED_BY_GUARDRAIL');
    console.log('✓ 7. Guardrail blocked unvalidated consumer-channel mutation without approval');

    // 8. Inbound n8n callback verification: unsigned rejected (401), signed accepted (200)
    const unsignedCbRes = await fetch(`${baseUrl}/api/loops/callbacks/n8n`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: firstRun.id, status: 'COMPLETED' }),
    });
    assert.strictEqual(unsignedCbRes.status, 401, 'Unsigned n8n callback must be rejected with 401');

    const cbBody = JSON.stringify({
      runId: firstRun.id,
      status: 'COMPLETED',
      output: { reconciledEntries: 18 },
    });
    const cbTs = String(Math.floor(Date.now() / 1000));
    const cbSig = signN8nPayload(cbBody, cbTs, TEST_WEBHOOK_SECRET);
    const signedCbRes = await fetch(`${baseUrl}/api/loops/callbacks/n8n`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DukaanMitra-Signature': cbSig,
        'X-DukaanMitra-Timestamp': cbTs,
      },
      body: cbBody,
    });
    assert.strictEqual(signedCbRes.status, 200, 'Valid HMAC-signed n8n callback must succeed');
    console.log('✓ 8. n8n completion callback HMAC verification (reject unsigned, accept signed) verified');

    // 9. Super admin pauses loop -> repeatable job removed immediately, queued scheduled run cancelled
    const pauseStart = Date.now();
    const pauseRes = await fetch(`${baseUrl}/api/loops/${financeLoop.id}/pause`, {
      method: 'POST',
      headers: authHeaders('u_founder', 'super_admin'),
      body: JSON.stringify({ reason: 'Repeated failures investigation' }),
    });
    const pauseElapsedMs = Date.now() - pauseStart;
    assert.strictEqual(pauseRes.status, 200);
    assert(pauseElapsedMs < 1000, `Pause must complete within 1s (took ${pauseElapsedMs}ms)`);
    const { loop: pausedLoop } = (await pauseRes.json()) as any;
    assert.strictEqual(pausedLoop.status, 'PAUSED');
    assert.strictEqual(pausedLoop.bullRepeatKey, null);

    const repeatableAfterPause = await loopQueue.getRepeatableJobs!();
    assert.strictEqual(
      repeatableAfterPause.some((j) => j.id === `loop:${financeLoop.id}`),
      false,
      'Repeatable job must be removed immediately upon pause',
    );

    // Simulate a queued scheduled job firing after pause -> must be CANCELLED without dispatching
    await orchestrator.processQueuedJob({
      id: 'late-job',
      data: {
        type: 'LOOP_TRIGGERED' as any,
        source: 'SYSTEM' as any,
        payload: {
          loopId: financeLoop.id,
          triggerType: 'SCHEDULED',
          scheduledAt: new Date(Date.now() + 50).toISOString(),
        },
        status: 'PENDING' as any,
      },
    } as any);
    assert.strictEqual(dispatchedRequests.length, 1, 'Paused loop must not dispatch queued scheduled job');
    console.log(`✓ 9. Super-admin pause removed repeatable job in ${pauseElapsedMs}ms and cancelled queued run`);

    // 10. Resume restores repeatable schedule & tenant isolation for client loops
    const resumeRes = await fetch(`${baseUrl}/api/loops/${financeLoop.id}/resume`, {
      method: 'POST',
      headers: authHeaders('u_founder', 'super_admin'),
    });
    assert.strictEqual(resumeRes.status, 200);
    const { loop: resumedLoop } = (await resumeRes.json()) as any;
    assert.strictEqual(resumedLoop.status, 'ACTIVE');
    assert(resumedLoop.bullRepeatKey, 'Resumed loop must re-register repeatable job key');

    // Merchant creates store-scoped loop for store_alpha; client from store_beta gets 403
    const merchantLoopRes = await fetch(`${baseUrl}/api/loops`, {
      method: 'POST',
      headers: authHeaders('u_merchant_a', 'client', 'store_alpha'),
      body: JSON.stringify({
        name: 'Low-Stock Reorder Draft',
        roleScope: 'client',
        domain: 'merchant',
        storeId: 'store_alpha',
        cronExpression: '0 */6 * * *',
        webhookUrl: 'https://hooks.n8n.dukaanops.in/reorder-draft',
      }),
    });
    assert.strictEqual(merchantLoopRes.status, 201);
    const { loop: merchantLoop } = (await merchantLoopRes.json()) as any;

    const crossTenantRes = await fetch(`${baseUrl}/api/loops/${merchantLoop.id}/pause`, {
      method: 'POST',
      headers: authHeaders('u_merchant_b', 'client', 'store_beta'),
    });
    assert.strictEqual(crossTenantRes.status, 403, 'Cross-tenant client access must return 403');
    console.log('✓ 10. Resume re-scheduling and cross-tenant merchant isolation verified');

    console.log('\n🎉 ALL OPERATIONAL LOOP ORCHESTRATOR TESTS PASSED!\n');
  } finally {
    server.close();
    await eventRouter.close();
  }
}

runTests().catch((err) => {
  console.error('❌ Loop orchestrator test failed:', err);
  process.exit(1);
});
