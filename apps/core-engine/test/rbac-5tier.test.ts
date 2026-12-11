import assert from 'node:assert/strict';
import crypto from 'crypto';
import type { Request, Response } from 'express';
import {
  CoreRole,
  requireStoreAccess,
  verifySignedCoreContext,
} from '../src/api/middleware/auth.middleware';
import { CANONICAL_ROLES as RBAC_ROLES, hasPermission } from '@dukaanmitra/rbac';

const TEST_SECRET = 'core-engine-5tier-rbac-test-secret';

function signContext(payload: Record<string, unknown>, secret = TEST_SECRET) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('hex');
  return { encoded, sig };
}

function runMiddleware(
  middleware: ReturnType<typeof requireStoreAccess>,
  coreAuth: { uid: string; role: CoreRole; shopId: string | null; storeId: string | null },
  storeId: string,
): { status: number; body: any; nextCalled: boolean } {
  let status = 200;
  let body: any = null;
  let nextCalled = false;

  const req = {
    method: 'POST',
    path: '/test',
    originalUrl: '/api/v1/test',
    params: { storeId },
    body: { storeId },
    coreAuth,
  } as unknown as Request;

  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;

  middleware(req, res, () => {
    nextCalled = true;
  });

  return { status, body, nextCalled };
}

async function run() {
  const exp = Math.floor(Date.now() / 1000) + 120;

  // 1. All 5 canonical roles pass verifySignedCoreContext
  for (const role of RBAC_ROLES) {
    const { encoded, sig } = signContext({ uid: `u_${role}`, role, storeId: 'store_1', exp });
    const ctx = verifySignedCoreContext(encoded, sig, TEST_SECRET);
    assert.ok(ctx, `Expected role ${role} to pass verifySignedCoreContext`);
    assert.equal(ctx!.role, role);
    assert.equal(ctx!.storeId, 'store_1');
  }

  // 2. Legacy and unrecognized roles fail closed (return null)
  for (const badRole of ['owner', 'staff', 'franchise_admin', 'manager', 'ai_agent', 'unknown']) {
    const { encoded, sig } = signContext({ uid: 'u_legacy', role: badRole, storeId: 'store_1', exp });
    const ctx = verifySignedCoreContext(encoded, sig, TEST_SECRET);
    assert.equal(ctx, null, `Expected legacy/unknown role ${badRole} to fail closed`);
  }

  // 3. Role-specific route boundaries via requireStoreAccess
  const writeSalesGuard = requireStoreAccess((req) => req.params.storeId, {
    requiredPermission: 'write:sales',
  });
  const writeInventoryGuard = requireStoreAccess((req) => req.params.storeId, {
    requiredPermission: 'write:inventory',
  });
  const ownerSettingsGuard = requireStoreAccess((req) => req.params.storeId, {
    requireOwner: true,
    requiredPermission: 'manage:settings',
  });

  // client can write sales, write inventory, and manage settings on own store
  assert.equal(
    runMiddleware(writeSalesGuard, { uid: 'u1', role: 'client', shopId: 'store_1', storeId: 'store_1' }, 'store_1').nextCalled,
    true,
  );
  assert.equal(
    runMiddleware(ownerSettingsGuard, { uid: 'u1', role: 'client', shopId: 'store_1', storeId: 'store_1' }, 'store_1').nextCalled,
    true,
  );
  // client blocked from another tenant's store with 403
  assert.equal(
    runMiddleware(writeSalesGuard, { uid: 'u1', role: 'client', shopId: 'store_1', storeId: 'store_1' }, 'store_2').status,
    403,
  );

  // delivery_lead can write inventory, but blocked from write:sales and requireOwner with 403
  assert.equal(
    runMiddleware(writeInventoryGuard, { uid: 'u2', role: 'delivery_lead', shopId: 'store_1', storeId: 'store_1' }, 'store_1').nextCalled,
    true,
  );
  assert.equal(
    runMiddleware(writeSalesGuard, { uid: 'u2', role: 'delivery_lead', shopId: 'store_1', storeId: 'store_1' }, 'store_1').status,
    403,
  );
  assert.equal(
    runMiddleware(ownerSettingsGuard, { uid: 'u2', role: 'delivery_lead', shopId: 'store_1', storeId: 'store_1' }, 'store_1').status,
    403,
  );

  // finance blocked from write:inventory with 403
  assert.equal(
    runMiddleware(writeInventoryGuard, { uid: 'u3', role: 'finance', shopId: 'store_1', storeId: 'store_1' }, 'store_1').status,
    403,
  );

  // sales_rep blocked from write:sales and write:inventory with 403
  assert.equal(
    runMiddleware(writeSalesGuard, { uid: 'u4', role: 'sales_rep', shopId: 'store_1', storeId: 'store_1' }, 'store_1').status,
    403,
  );
  assert.equal(
    runMiddleware(writeInventoryGuard, { uid: 'u4', role: 'sales_rep', shopId: 'store_1', storeId: 'store_1' }, 'store_1').status,
    403,
  );

  // super_admin passes cross-tenant
  assert.equal(
    runMiddleware(ownerSettingsGuard, { uid: 'u0', role: 'super_admin', shopId: null, storeId: null }, 'store_99').nextCalled,
    true,
  );

  // Sanity check shared matrix permission parity
  assert.equal(hasPermission('finance', 'read:proposals'), true);
  assert.equal(hasPermission('sales_rep', 'read:khata'), false);

  console.log('ALL CORE ENGINE 5-TIER RBAC TESTS PASSED!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
