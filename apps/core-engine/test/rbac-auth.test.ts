import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import {
  requireStoreAccess,
  verifySignedCoreContext,
  type CoreAuthenticatedRequest,
} from '../src/api/middleware/auth.middleware';
import { CANONICAL_ROLES } from '../../../packages/rbac-contract';

const TEST_SECRET = 'test-core-engine-rbac-secret-32chars';

function signContext(payload: Record<string, unknown>, secret = TEST_SECRET) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('hex');
  return { encoded, sig };
}

function runMiddleware(
  mw: ReturnType<typeof requireStoreAccess>,
  coreAuth: CoreAuthenticatedRequest['coreAuth'],
  targetStoreId: string,
) {
  let nextCalled = false;
  let statusCode = 200;
  let body: unknown = null;

  const req = {
    coreAuth,
    params: { storeId: targetStoreId },
  } as unknown as CoreAuthenticatedRequest;

  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;

  mw(req as unknown as Request, res, () => {
    nextCalled = true;
  });

  return { nextCalled, statusCode, body };
}

// 1. All five canonical roles verify cleanly
const futureExp = Math.floor(Date.now() / 1000) + 120;
for (const role of CANONICAL_ROLES) {
  const { encoded, sig } = signContext({
    uid: `usr_${role}`,
    role,
    shopId: 'store_a',
    exp: futureExp,
  });
  const ctx = verifySignedCoreContext(encoded, sig, TEST_SECRET);
  assert.ok(ctx, `Expected canonical role '${role}' to verify`);
  assert.equal(ctx.role, role);
}

// 2. Phase-1 legacy aliases resolve to canonical roles
process.env.RBAC_ALLOW_LEGACY_ALIASES = 'true';
{
  const { encoded, sig } = signContext({
    uid: 'usr_legacy_owner',
    role: 'owner',
    shopId: 'store_a',
    exp: futureExp,
  });
  const ctx = verifySignedCoreContext(encoded, sig, TEST_SECRET);
  assert.ok(ctx);
  assert.equal(ctx.role, 'client');
}

// 3. Phase-2 cutoff rejects legacy roles cleanly
process.env.RBAC_ALLOW_LEGACY_ALIASES = 'false';
for (const legacy of ['owner', 'staff', 'franchise_admin', 'manager', 'viewer']) {
  const { encoded, sig } = signContext({
    uid: `usr_${legacy}`,
    role: legacy,
    shopId: 'store_a',
    exp: futureExp,
  });
  const ctx = verifySignedCoreContext(encoded, sig, TEST_SECRET);
  assert.equal(ctx, null, `Expected legacy role '${legacy}' to be rejected when aliases disabled`);
}
delete process.env.RBAC_ALLOW_LEGACY_ALIASES;

// 4. Tenant isolation & role capability enforcement
const readMw = requireStoreAccess((req) => req.params.storeId, { allowFranchiseRead: true });
const ownerMw = requireStoreAccess((req) => req.params.storeId, { requireOwner: true });

// client reading own store -> allowed; reading another tenant -> 403
assert.equal(
  runMiddleware(readMw, { uid: 'u1', role: 'client', shopId: 'store_a', storeId: 'store_a' }, 'store_a').nextCalled,
  true,
);
assert.equal(
  runMiddleware(readMw, { uid: 'u1', role: 'client', shopId: 'store_a', storeId: 'store_a' }, 'store_b').statusCode,
  403,
);

// client on requireOwner for own store -> allowed; sales_rep / delivery_lead / finance -> 403
assert.equal(
  runMiddleware(ownerMw, { uid: 'u1', role: 'client', shopId: 'store_a', storeId: 'store_a' }, 'store_a').nextCalled,
  true,
);
for (const nonOwner of ['sales_rep', 'delivery_lead', 'finance'] as const) {
  const res = runMiddleware(
    ownerMw,
    { uid: `u_${nonOwner}`, role: nonOwner, shopId: 'store_a', storeId: 'store_a' },
    'store_a',
  );
  assert.equal(res.nextCalled, false);
  assert.equal(res.statusCode, 403);
}

// delivery_lead can cross-tenant read when allowFranchiseRead is true, but cannot mutate another tenant
assert.equal(
  runMiddleware(readMw, { uid: 'u_dl', role: 'delivery_lead', shopId: 'store_a', storeId: 'store_a' }, 'store_b').nextCalled,
  true,
);
const writeMw = requireStoreAccess((req) => req.params.storeId);
assert.equal(
  runMiddleware(writeMw, { uid: 'u_dl', role: 'delivery_lead', shopId: 'store_a', storeId: 'store_a' }, 'store_b').statusCode,
  403,
);

// super_admin allowed across tenants and owner mutations
assert.equal(
  runMiddleware(ownerMw, { uid: 'u_sa', role: 'super_admin', shopId: null, storeId: null }, 'store_b').nextCalled,
  true,
);

console.log('ALL CORE-ENGINE RBAC AUTH MIDDLEWARE TESTS PASSED!');
