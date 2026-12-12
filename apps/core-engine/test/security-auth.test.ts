import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { verifySignedCoreContext } from '../src/api/middleware/auth.middleware';
import { createAppRoutes } from '../src/api/routes/app.routes';
import { EventRouter } from '../src/core/events/event-router';

const TEST_SECRET = 'ci-core-engine-internal-secret-32b';

function signCoreContext(payload: Record<string, unknown>, secret = TEST_SECRET) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('hex');
  return { encoded, signature };
}

async function httpRequest(
  server: http.Server,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const addr = server.address();
  assert(addr && typeof addr === 'object', 'Server must be listening');
  const bodyStr = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method: options.method ?? 'GET',
        headers: {
          ...(bodyStr ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(bodyStr)) } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function main() {
  // 1. Unit tests for verifySignedCoreContext
  const valid = signCoreContext({
    uid: 'client_1',
    role: 'client',
    storeId: 'store_A',
    exp: Math.floor(Date.now() / 1000) + 60,
  });
  const ctx = verifySignedCoreContext(valid.encoded, valid.signature, TEST_SECRET);
  assert(ctx !== null, 'Valid signed core context must verify');
  assert.equal(ctx.uid, 'client_1');
  assert.equal(ctx.role, 'client');
  assert.equal(ctx.storeId, 'store_A');

  // Expired token rejected
  const expired = signCoreContext({
    uid: 'client_1',
    role: 'client',
    storeId: 'store_A',
    exp: Math.floor(Date.now() / 1000) - 10,
  });
  assert.equal(verifySignedCoreContext(expired.encoded, expired.signature, TEST_SECRET), null);

  // Tampered signature rejected
  assert.equal(verifySignedCoreContext(valid.encoded, '0'.repeat(64), TEST_SECRET), null);

  // Invalid role rejected
  const invalidRole = signCoreContext({
    uid: 'owner_1',
    role: 'anonymous',
    storeId: 'store_A',
    exp: Math.floor(Date.now() / 1000) + 60,
  });
  assert.equal(verifySignedCoreContext(invalidRole.encoded, invalidRole.signature, TEST_SECRET), null);

  // Missing secret fails closed
  assert.equal(verifySignedCoreContext(valid.encoded, valid.signature, ''), null);

  // 2. Route-level tests on createAppRoutes (/sales and /stores/:storeId/inventory)
  const routedEvents: any[] = [];
  const fakeEventRouter = {
    route: async (ev: any) => {
      routedEvents.push(ev);
    },
  } as unknown as EventRouter;
  const fakePrisma = {} as unknown as PrismaClient;

  const app = express();
  app.use(express.json());
  app.use('/api/v1', createAppRoutes(fakeEventRouter, fakePrisma));

  const prevSecret = process.env.CORE_ENGINE_INTERNAL_SECRET;
  process.env.CORE_ENGINE_INTERNAL_SECRET = TEST_SECRET;

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    // Unauthenticated POST /sales must return 401
    const unauth = await httpRequest(server, '/api/v1/sales', {
      method: 'POST',
      body: { storeId: 'store_A', amount: 150, mode: 'CASH' },
    });
    assert.equal(unauth.status, 401);

    // Cross-tenant POST /sales (token for store_A attempting to write store_B) must return 403
    const crossTenant = await httpRequest(server, '/api/v1/sales', {
      method: 'POST',
      headers: {
        'X-Core-Auth-Context': valid.encoded,
        'X-Core-Auth-Signature': valid.signature,
      },
      body: { storeId: 'store_B', amount: 150, mode: 'CASH' },
    });
    assert.equal(crossTenant.status, 403);

    // Non-owner role (sales_rep) cannot mutate owner-only endpoints like POST /knowledge (403)
    const salesRep = signCoreContext({
      uid: 'sr_1',
      role: 'sales_rep',
      storeId: 'store_A',
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const salesRepMutation = await httpRequest(server, '/api/v1/knowledge', {
      method: 'POST',
      headers: {
        'X-Core-Auth-Context': salesRep.encoded,
        'X-Core-Auth-Signature': salesRep.signature,
      },
      body: { storeId: 'store_A', title: 'Pricing Policy', content: 'No discount' },
    });
    assert.equal(salesRepMutation.status, 403);

    // Valid same-tenant POST /sales succeeds with 201 and uses verified storeId
    const okSale = await httpRequest(server, '/api/v1/sales', {
      method: 'POST',
      headers: {
        'X-Core-Auth-Context': valid.encoded,
        'X-Core-Auth-Signature': valid.signature,
      },
      body: { storeId: 'store_A', amount: 250, mode: 'UPI' },
    });
    assert.equal(okSale.status, 201);
    assert.equal(routedEvents.length, 1);
    assert.equal(routedEvents[0].payload.storeId, 'store_A');

    console.log('✅ Core Engine security auth verification passed (HMAC + tenant isolation + RBAC)');
  } finally {
    if (prevSecret === undefined) {
      delete process.env.CORE_ENGINE_INTERNAL_SECRET;
    } else {
      process.env.CORE_ENGINE_INTERNAL_SECRET = prevSecret;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('❌ Core Engine security auth verification failed:', err);
  process.exit(1);
});
