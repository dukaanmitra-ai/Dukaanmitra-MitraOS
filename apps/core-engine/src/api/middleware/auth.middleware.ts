import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import {
  CanonicalRole,
  RbacPermission,
  VALID_CANONICAL_ROLES,
  buildDenialAuditRecord,
  hasPermission,
  isCanonicalRole,
} from '@dukaanmitra/rbac';

export type CoreRole = CanonicalRole;

export interface CoreAuthContext {
  readonly uid: string;
  readonly role: CoreRole;
  readonly shopId: string | null;
  readonly storeId: string | null;
}

export interface CoreAuthenticatedRequest extends Request {
  coreAuth?: CoreAuthContext;
  rawBody?: Buffer;
}

export const VALID_ROLES: ReadonlySet<CoreRole> = VALID_CANONICAL_ROLES;

export interface StoreAccessOptions {
  requireOwner?: boolean;
  allowFranchiseRead?: boolean;
  requiredPermission?: RbacPermission;
  allowedRoles?: readonly CoreRole[];
}

function logRbacDenial(params: {
  actorId?: string | null;
  role?: string | null;
  action: string;
  resource: string;
  tenantId?: string | null;
  reason: string;
  requiredPermissions?: readonly string[];
  statusCode?: 401 | 403;
}): void {
  const record = buildDenialAuditRecord({
    service: 'core-engine',
    surface: 'desktop',
    ...params,
  });
  console.warn(JSON.stringify(record));
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies a signed internal gateway context header (`X-Core-Auth-Context` base64url JSON +
 * `X-Core-Auth-Signature` HMAC-SHA256 hex using `CORE_ENGINE_INTERNAL_SECRET`).
 * Validates that the role is one of the 5 canonical RBAC tiers and enforces replay window (`exp`).
 */
export function verifySignedCoreContext(
  encodedContext: string | undefined,
  signatureHex: string | undefined,
  secret = process.env.CORE_ENGINE_INTERNAL_SECRET,
  nowMs = Date.now(),
): CoreAuthContext | null {
  const cleanSecret = (secret || '').trim();
  if (!cleanSecret || !encodedContext || !signatureHex) return null;

  const expectedSig = crypto
    .createHmac('sha256', cleanSecret)
    .update(encodedContext)
    .digest('hex');

  if (!timingSafeEqualStr(expectedSig, signatureHex.trim())) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedContext, 'base64url').toString('utf8'),
    ) as {
      uid?: unknown;
      role?: unknown;
      shopId?: unknown;
      storeId?: unknown;
      exp?: unknown;
    };

    if (typeof parsed.uid !== 'string' || !parsed.uid.trim()) return null;
    if (!isCanonicalRole(parsed.role) || !VALID_ROLES.has(parsed.role)) {
      logRbacDenial({
        actorId: parsed.uid.trim(),
        role: typeof parsed.role === 'string' ? parsed.role : null,
        action: 'auth.verify_signed_context',
        resource: 'core-engine',
        reason: `Unrecognized role '${String(parsed.role)}'`,
        statusCode: 401,
      });
      return null;
    }
    if (typeof parsed.exp !== 'number' || parsed.exp * 1000 <= nowMs) {
      return null;
    }

    const shopId =
      typeof parsed.shopId === 'string' && parsed.shopId.trim()
        ? parsed.shopId.trim()
        : null;
    const storeId =
      typeof parsed.storeId === 'string' && parsed.storeId.trim()
        ? parsed.storeId.trim()
        : shopId;

    return Object.freeze({
      uid: parsed.uid.trim(),
      role: parsed.role,
      shopId,
      storeId,
    });
  } catch {
    return null;
  }
}

/**
 * Fail-closed authentication middleware for Core Engine REST endpoints.
 * Never trusts request.body.role, request.body.actor, or unverified headers.
 */
export function requireCoreAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const signedCtx = verifySignedCoreContext(
    req.header('x-core-auth-context'),
    req.header('x-core-auth-signature'),
  );

  if (!signedCtx) {
    logRbacDenial({
      action: `${req.method} ${req.path}`,
      resource: req.originalUrl || req.path,
      reason: 'Missing or invalid verified server auth context',
      statusCode: 401,
    });
    res.status(401).json({
      success: false,
      error: 'Authentication required. Missing or invalid verified server auth context.',
    });
    return;
  }

  (req as CoreAuthenticatedRequest).coreAuth = signedCtx;
  next();
}

/**
 * Enforces strict 5-tier RBAC role boundaries and tenant isolation against the verified CoreAuthContext.
 */
export function requireStoreAccess(
  extractStoreId: (req: Request) => string | undefined,
  options: StoreAccessOptions = {},
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ctx = (req as CoreAuthenticatedRequest).coreAuth;
    if (!ctx) {
      res.status(401).json({ success: false, error: 'Authentication required.' });
      return;
    }

    const targetStoreId = (extractStoreId(req) || '').trim();
    if (!targetStoreId) {
      res.status(400).json({ success: false, error: 'A valid storeId is required.' });
      return;
    }

    if (ctx.role === 'super_admin') {
      next();
      return;
    }

    if (options.allowedRoles && !options.allowedRoles.includes(ctx.role)) {
      const reason = `Forbidden: role '${ctx.role}' is not allowed on this route.`;
      logRbacDenial({
        actorId: ctx.uid,
        role: ctx.role,
        tenantId: targetStoreId,
        action: `${req.method} ${req.path}`,
        resource: req.originalUrl || req.path,
        reason,
        statusCode: 403,
      });
      res.status(403).json({ success: false, error: reason });
      return;
    }

    if (options.requiredPermission && !hasPermission(ctx.role, options.requiredPermission)) {
      const reason = `Forbidden: role '${ctx.role}' lacks permission '${options.requiredPermission}'.`;
      logRbacDenial({
        actorId: ctx.uid,
        role: ctx.role,
        tenantId: targetStoreId,
        action: `${req.method} ${req.path}`,
        resource: req.originalUrl || req.path,
        reason,
        requiredPermissions: [options.requiredPermission],
        statusCode: 403,
      });
      res.status(403).json({ success: false, error: reason });
      return;
    }

    if (options.requireOwner && ctx.role !== 'client') {
      const reason = `Forbidden: merchant client owner role is required (caller role: '${ctx.role}').`;
      logRbacDenial({
        actorId: ctx.uid,
        role: ctx.role,
        tenantId: targetStoreId,
        action: `${req.method} ${req.path}`,
        resource: req.originalUrl || req.path,
        reason,
        statusCode: 403,
      });
      res.status(403).json({ success: false, error: reason });
      return;
    }

    // Tenant isolation for store-scoped tiers
    const allowedStore = ctx.storeId || ctx.shopId;
    if (!allowedStore || allowedStore !== targetStoreId) {
      const canCrossStoreRead =
        Boolean(options.allowFranchiseRead) &&
        !options.requireOwner &&
        (ctx.role === 'finance' || ctx.role === 'delivery_lead');
      if (canCrossStoreRead) {
        next();
        return;
      }
      const reason = 'Forbidden: cross-tenant store access denied.';
      logRbacDenial({
        actorId: ctx.uid,
        role: ctx.role,
        tenantId: targetStoreId,
        action: `${req.method} ${req.path}`,
        resource: req.originalUrl || req.path,
        reason,
        statusCode: 403,
      });
      res.status(403).json({ success: false, error: reason });
      return;
    }

    next();
  };
}

/**
 * Verifies the target product belongs to the caller's authorized store and role permissions before mutation.
 */
export function requireProductStoreAccess(
  prisma: PrismaClient,
  options: { requireOwner?: boolean; requiredPermission?: RbacPermission } = {},
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const ctx = (req as CoreAuthenticatedRequest).coreAuth;
    if (!ctx) {
      res.status(401).json({ success: false, error: 'Authentication required.' });
      return;
    }

    const productId = (req.params.id || '').trim();
    if (!productId) {
      res.status(400).json({ success: false, error: 'Product ID is required.' });
      return;
    }

    try {
      const product = await prisma.product.findUnique({
        where: { id: productId },
        select: { id: true, storeId: true },
      });

      if (!product) {
        res.status(404).json({ success: false, error: 'Product not found.' });
        return;
      }

      if (ctx.role === 'super_admin') {
        next();
        return;
      }

      const requiredPerm = options.requiredPermission ?? 'write:inventory';
      if (!hasPermission(ctx.role, requiredPerm)) {
        const reason = `Forbidden: role '${ctx.role}' lacks permission '${requiredPerm}'.`;
        logRbacDenial({
          actorId: ctx.uid,
          role: ctx.role,
          tenantId: product.storeId,
          action: `${req.method} ${req.path}`,
          resource: req.originalUrl || req.path,
          reason,
          requiredPermissions: [requiredPerm],
          statusCode: 403,
        });
        res.status(403).json({ success: false, error: reason });
        return;
      }

      const allowedStore = ctx.storeId || ctx.shopId;
      if (!allowedStore || product.storeId !== allowedStore) {
        const reason = 'Forbidden: product does not belong to your authorized store.';
        logRbacDenial({
          actorId: ctx.uid,
          role: ctx.role,
          tenantId: product.storeId,
          action: `${req.method} ${req.path}`,
          resource: req.originalUrl || req.path,
          reason,
          statusCode: 403,
        });
        res.status(403).json({ success: false, error: reason });
        return;
      }

      if (options.requireOwner && ctx.role !== 'client') {
        const reason = `Forbidden: merchant client owner role is required (caller role: '${ctx.role}').`;
        logRbacDenial({
          actorId: ctx.uid,
          role: ctx.role,
          tenantId: product.storeId,
          action: `${req.method} ${req.path}`,
          resource: req.originalUrl || req.path,
          reason,
          statusCode: 403,
        });
        res.status(403).json({ success: false, error: reason });
        return;
      }

      next();
    } catch {
      res.status(500).json({ success: false, error: 'Authorization verification failed.' });
    }
  };
}

/**
 * Shared-secret verification for internal OpenWA gateway bridge calls.
 */
export function requireGatewayBridgeSecret(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const configured = (process.env.GATEWAY_API_SECRET || '').trim();
  if (!configured) {
    res.status(503).json({ error: 'Gateway bridge secret is not configured.' });
    return;
  }
  const provided = (req.header('x-gateway-secret') || '').trim();
  if (!timingSafeEqualStr(provided, configured)) {
    res.status(401).json({ error: 'Unauthorized gateway bridge request.' });
    return;
  }
  next();
}
