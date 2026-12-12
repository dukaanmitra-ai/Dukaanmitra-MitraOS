import assert from 'assert';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import { AddressInfo } from 'net';
import {
  CoreRole,
  VALID_ROLES,
  verifySignedCoreContext,
} from '../src/api/middleware/auth.middleware';
import { createIntegrationRoutes } from '../src/api/routes/integration.routes';
import { createSyncRoutes } from '../src/api/routes/sync.routes';
import { SyncService } from '../src/core/integration/sync.service';

const TEST_SECRET = 'core_engine_test_secret_2026';

function signContext(payload: {
  uid: string;
  role: string;
  shopId?: string | null;
  storeId?: string | null;
  exp?: number;
}, secret = TEST_SECRET): Record<string, string> {
  const fullPayload = {
    uid: payload.uid,
    role: payload.role,
    shopId: payload.shopId ?? payload.storeId ?? null,
    storeId: payload.storeId ?? payload.shopId ?? null,
    exp: payload.exp ?? Math.floor(Date.now() / 1000) + 60,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('hex');
  return {
    'X-Core-Auth-Context': encoded,
    'X-Core-Auth-Signature': sig,
  };
}

async function postJson(
  baseUrl: string,
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

async function runTests() {
  console.log('🛡️ Starting Core Engine Governance, 5-Tier RBAC & Tenant-Scoped Sync Test Suite...');

  // 1. Verify all 5 RBAC tiers + shop roles are in VALID_ROLES
  const expectedRoles: CoreRole[] = [
    'super_admin',
    'finance',
    'operations',
    'support',
    'developer',
    'owner',
    'manager',
    'franchise_admin',
    'staff',
  ];
  for (const role of expectedRoles) {
    assert(VALID_ROLES.has(role), `Expected VALID_ROLES to include '${role}'`);
    const hdrs = signContext({ uid: `u_${role}`, role, storeId: 'store_a' });
    const verified = verifySignedCoreContext(
      hdrs['X-Core-Auth-Context'],
      hdrs['X-Core-Auth-Signature'],
      TEST_SECRET,
    );
    assert(verified && verified.role === role, `Expected signed context verification for role '${role}'`);
  }
  console.log('   ✓ 5-tier RBAC and shop roles validated in VALID_ROLES');

  // Setup Express app with integration + sync routes
  const routedEvents: any[] = [];
  const fakeEventRouter = {
    route: async (evt: any) => {
      routedEvents.push(evt);
    },
  };

  const prismaCalls: { customerWhere?: any; saleWhere?: any; eventWhere?: any; auditCreated?: any } = {};
  const fakePrisma: any = {
    customer: {
      findMany: async (args: any) => {
        prismaCalls.customerWhere = args.where;
        return [];
      },
    },
    sale: {
      findMany: async (args: any) => {
        prismaCalls.saleWhere = args.where;
        return [];
      },
    },
    event: {
      findMany: async (args: any) => {
        prismaCalls.eventWhere = args.where;
        return [];
      },
      create: async (args: any) => {
        prismaCalls.auditCreated = args.data;
        return { id: 'evt_audit_1', ...args.data };
      },
    },
  };
  const fakeBaazarSync: any = {
    syncCustomer: async () => undefined,
    syncSale: async () => undefined,
    publishEvent: async () => undefined,
  };
  const syncService = new SyncService(fakePrisma, fakeBaazarSync);

  const app = express();
  app.use(express.json());
  app.use('/api/integration', createIntegrationRoutes(fakeEventRouter as any));
  app.use('/api/sync', createSyncRoutes(syncService));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 2. Fail closed with HTTP 503 when CORE_ENGINE_INTERNAL_SECRET is unset
    delete process.env.CORE_ENGINE_INTERNAL_SECRET;
    const res503Events = await postJson(baseUrl, '/api/integration/events', {
      type: 'SALE_ADD',
      payload: { amount: 100, mode: 'CASH', storeId: 'store_a' },
    });
    assert.strictEqual(res503Events.status, 503, 'Expected 503 on /events when secret unset');

    const res503Sync = await postJson(baseUrl, '/api/sync/run', { limit: 10 });
    assert.strictEqual(res503Sync.status, 503, 'Expected 503 on /sync/run when secret unset');
    console.log('   ✓ Fail-closed HTTP 503 verified when CORE_ENGINE_INTERNAL_SECRET is unset');

    // Configure secret for auth/RBAC/tenant tests
    process.env.CORE_ENGINE_INTERNAL_SECRET = TEST_SECRET;

    // 3. Unauthenticated calls return 401
    const res401Events = await postJson(baseUrl, '/api/integration/events', {
      type: 'SALE_ADD',
      payload: { amount: 100, mode: 'CASH', storeId: 'store_a' },
    });
    assert.strictEqual(res401Events.status, 401, 'Expected 401 on unauthenticated /events');

    const res401Sync = await postJson(baseUrl, '/api/sync/run', { limit: 10 });
    assert.strictEqual(res401Sync.status, 401, 'Expected 401 on unauthenticated /sync/run');
    console.log('   ✓ Unauthenticated /events and /sync/run return HTTP 401');

    // 4. Unauthorized role (support) returns 403
    const supportHeaders = signContext({ uid: 'u_sup', role: 'support', storeId: 'store_a' });
    const res403RoleEvents = await postJson(
      baseUrl,
      '/api/integration/events',
      { type: 'SALE_ADD', payload: { amount: 100, mode: 'CASH', storeId: 'store_a' } },
      supportHeaders,
    );
    assert.strictEqual(res403RoleEvents.status, 403, 'Expected 403 for support role on /events');

    const res403RoleSync = await postJson(baseUrl, '/api/sync/run', { limit: 10 }, supportHeaders);
    assert.strictEqual(res403RoleSync.status, 403, 'Expected 403 for support role on /sync/run');
    console.log('   ✓ Unauthorized RBAC roles return HTTP 403');

    // 5. Cross-tenant requests return 403
    const finStoreAHeaders = signContext({ uid: 'u_fin', role: 'finance', storeId: 'store_a' });
    const res403CrossEvents = await postJson(
      baseUrl,
      '/api/integration/events',
      { type: 'SALE_ADD', payload: { amount: 100, mode: 'CASH', storeId: 'store_b' } },
      finStoreAHeaders,
    );
    assert.strictEqual(res403CrossEvents.status, 403, 'Expected 403 for cross-tenant /events');

    const res403CrossSync = await postJson(
      baseUrl,
      '/api/sync/run',
      { limit: 10, storeId: 'store_b' },
      finStoreAHeaders,
    );
    assert.strictEqual(res403CrossSync.status, 403, 'Expected 403 for cross-tenant /sync/run');
    console.log('   ✓ Cross-tenant requests return HTTP 403');

    // 6. Valid /events returns 202 and deduplicates on X-Idempotency-Key
    const res202First = await postJson(
      baseUrl,
      '/api/integration/events',
      { id: 'evt_1', type: 'SALE_ADD', payload: { amount: 450, mode: 'UPI', storeId: 'store_a' } },
      { ...finStoreAHeaders, 'X-Idempotency-Key': 'idemp_evt_1' },
    );
    assert.strictEqual(res202First.status, 202);
    assert.strictEqual(res202First.body.deduplicated, false);
    assert.strictEqual(routedEvents.length, 1);

    const res202Replay = await postJson(
      baseUrl,
      '/api/integration/events',
      { id: 'evt_1', type: 'SALE_ADD', payload: { amount: 450, mode: 'UPI', storeId: 'store_a' } },
      { ...finStoreAHeaders, 'X-Idempotency-Key': 'idemp_evt_1' },
    );
    assert.strictEqual(res202Replay.status, 202);
    assert.strictEqual(res202Replay.body.deduplicated, true);
    assert.strictEqual(routedEvents.length, 1, 'Duplicate event should not be re-routed');
    console.log('   ✓ /events accepts valid signed events (202) and deduplicates retries');

    // 7. Valid tenant-scoped /sync/run scopes Prisma queries to store_a and writes audit record
    const res200Sync = await postJson(
      baseUrl,
      '/api/sync/run',
      { limit: 25 },
      finStoreAHeaders,
    );
    assert.strictEqual(res200Sync.status, 200);
    assert.strictEqual(res200Sync.body.storeId, 'store_a');
    assert.deepStrictEqual(prismaCalls.saleWhere, { storeId: 'store_a' });
    assert(prismaCalls.auditCreated && prismaCalls.auditCreated.type === 'AUDIT_SYNC_RUN');
    assert.strictEqual(prismaCalls.auditCreated.payload.actorId, 'u_fin');
    assert.strictEqual(prismaCalls.auditCreated.payload.storeId, 'store_a');
    console.log('   ✓ /sync/run enforces tenant-scoped Prisma queries and records audit log');

    console.log('🎉 ALL CORE ENGINE GOVERNANCE & SYNC TESTS PASSED!');
  } finally {
    server.close();
  }
}

runTests().catch((err) => {
  console.error('❌ Core Engine governance test failed:', err);
  process.exit(1);
});
