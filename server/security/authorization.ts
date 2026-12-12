import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { MvpRole } from "../../services/adapters/types";
import type { AuthenticatedRequest, ServerAuthContext } from "./authContext";
import { ServerSecurityError } from "./firebaseAdmin";
import { sendSafeError } from "./guards";

export type PlatformPermission =
  | "shop:read"
  | "shop:update"
  | "shop:delete"
  | "khata:parse"
  | "ledger:read"
  | "ledger:write"
  | "ledger:history:read"
  | "ledger:consumer:read"
  | "customer:read"
  | "customer:write"
  | "insights:read"
  | "insights:delete"
  | "ai:invoke"
  | "ai:approve_action"
  | "whatsapp:send"
  | "billing:manage"
  | "admin:metrics"
  | "admin:shops";

/**
 * 5-Tier RBAC + Legacy & Consumer Permission Matrix:
 * - Tier 5: super_admin (global platform read/write/admin)
 * - Tier 4: finance / owner (shop-scoped full financial & ledger read/write/approval)
 * - Tier 3: operations (shop-scoped operational khata read/write) & franchise_admin (cross-shop read-only)
 * - Tier 2: support / staff (shop-scoped khata read/write, no admin/billing/shop settings)
 * - Tier 1: developer (shop-scoped read-only & parse preview; no ledger writes)
 * - Consumer: consumer (self-scoped historical ledger read ONLY; no merchant reads or writes)
 */
const ROLE_PERMISSIONS: Readonly<Record<MvpRole, ReadonlySet<PlatformPermission>>> = {
  consumer: new Set<PlatformPermission>([
    "ledger:consumer:read",
  ]),
  developer: new Set<PlatformPermission>([
    "shop:read",
    "khata:parse",
    "ledger:read",
    "ledger:history:read",
    "customer:read",
    "insights:read",
    "ai:invoke",
  ]),
  support: new Set<PlatformPermission>([
    "shop:read",
    "khata:parse",
    "ledger:read",
    "ledger:write",
    "ledger:history:read",
    "customer:read",
    "customer:write",
    "insights:read",
    "ai:invoke",
  ]),
  staff: new Set<PlatformPermission>([
    "shop:read",
    "khata:parse",
    "ledger:read",
    "ledger:write",
    "ledger:history:read",
    "customer:read",
    "customer:write",
    "insights:read",
    "ai:invoke",
  ]),
  operations: new Set<PlatformPermission>([
    "shop:read",
    "khata:parse",
    "ledger:read",
    "ledger:write",
    "ledger:history:read",
    "customer:read",
    "customer:write",
    "insights:read",
    "ai:invoke",
    "whatsapp:send",
  ]),
  finance: new Set<PlatformPermission>([
    "shop:read",
    "khata:parse",
    "ledger:read",
    "ledger:write",
    "ledger:history:read",
    "ledger:consumer:read",
    "customer:read",
    "customer:write",
    "insights:read",
    "ai:invoke",
    "ai:approve_action",
    "billing:manage",
  ]),
  owner: new Set<PlatformPermission>([
    "shop:read",
    "shop:update",
    "khata:parse",
    "ledger:read",
    "ledger:write",
    "ledger:history:read",
    "ledger:consumer:read",
    "customer:read",
    "customer:write",
    "insights:read",
    "insights:delete",
    "ai:invoke",
    "ai:approve_action",
    "whatsapp:send",
    "billing:manage",
  ]),
  franchise_admin: new Set<PlatformPermission>([
    "shop:read",
    "khata:parse",
    "ledger:read",
    "ledger:history:read",
    "customer:read",
    "insights:read",
    "admin:metrics",
    "admin:shops",
  ]),
  super_admin: new Set<PlatformPermission>([
    "shop:read",
    "shop:update",
    "shop:delete",
    "khata:parse",
    "ledger:read",
    "ledger:write",
    "ledger:history:read",
    "ledger:consumer:read",
    "customer:read",
    "customer:write",
    "insights:read",
    "insights:delete",
    "ai:invoke",
    "ai:approve_action",
    "whatsapp:send",
    "billing:manage",
    "admin:metrics",
    "admin:shops",
  ]),
};

export function requireAuthenticatedUser(
  ctx: ServerAuthContext | undefined | null,
): ServerAuthContext {
  if (!ctx || !ctx.uid) {
    throw new ServerSecurityError(
      401,
      "UNAUTHENTICATED",
      "Authentication required.",
    );
  }
  return ctx;
}

export function requireActiveUser(
  ctx: ServerAuthContext | undefined | null,
): ServerAuthContext {
  const authed = requireAuthenticatedUser(ctx);
  if (authed.status === "suspended") {
    throw new ServerSecurityError(
      403,
      "ACCOUNT_SUSPENDED",
      "Suspended accounts cannot perform this operation.",
    );
  }
  if (authed.status !== "active") {
    throw new ServerSecurityError(
      403,
      "ACCOUNT_INACTIVE",
      "Only active accounts can perform this operation.",
    );
  }
  if (
    authed.sessionRevokedAtMs !== null &&
    authed.sessionRevokedAtMs > authed.authTimeMs
  ) {
    throw new ServerSecurityError(
      401,
      "SESSION_REVOKED",
      "Session has been revoked. Please sign in again.",
    );
  }
  return authed;
}

export function requirePlatformAdmin(
  ctx: ServerAuthContext | undefined | null,
  options: { superAdminOnly?: boolean } = {},
): ServerAuthContext {
  const active = requireActiveUser(ctx);
  if (options.superAdminOnly) {
    if (active.role !== "super_admin") {
      throw new ServerSecurityError(
        403,
        "FORBIDDEN",
        "Super Admin privileges are required.",
      );
    }
    return active;
  }

  if (active.role !== "super_admin" && active.role !== "franchise_admin") {
    throw new ServerSecurityError(
      403,
      "FORBIDDEN",
      "Platform administrator privileges are required.",
    );
  }
  return active;
}

export function requireShopMembership(
  ctx: ServerAuthContext | undefined | null,
  targetShopId: string | undefined | null,
  options: { allowFranchiseRead?: boolean } = {},
): ServerAuthContext {
  const active = requireActiveUser(ctx);
  const cleanShopId = typeof targetShopId === "string" ? targetShopId.trim() : "";
  if (!cleanShopId) {
    throw new ServerSecurityError(
      400,
      "INVALID_SHOP_ID",
      "A valid shopId is required.",
    );
  }

  if (active.role === "super_admin") {
    return active;
  }

  if (active.role === "franchise_admin" && options.allowFranchiseRead) {
    return active;
  }

  if (!active.shopId || active.shopId !== cleanShopId) {
    throw new ServerSecurityError(
      403,
      "CROSS_TENANT_DENIED",
      "You are not authorized to access this shop.",
    );
  }

  return active;
}

export function requireShopOwner(
  ctx: ServerAuthContext | undefined | null,
  targetShopId: string | undefined | null,
  shopOwnerUid?: string | null,
): ServerAuthContext {
  const member = requireShopMembership(ctx, targetShopId);
  if (member.role === "super_admin") {
    return member;
  }
  if (member.role !== "owner") {
    throw new ServerSecurityError(
      403,
      "OWNER_ROLE_REQUIRED",
      "Only the shop owner can perform this action.",
    );
  }
  if (shopOwnerUid && shopOwnerUid !== member.uid) {
    throw new ServerSecurityError(
      403,
      "CROSS_TENANT_DENIED",
      "Shop ownership verification failed.",
    );
  }
  return member;
}

export function requirePermission(
  ctx: ServerAuthContext | undefined | null,
  permission: PlatformPermission,
  targetShopId?: string | null,
): ServerAuthContext {
  const active = requireActiveUser(ctx);
  const allowed = ROLE_PERMISSIONS[active.role];
  if (!allowed || !allowed.has(permission)) {
    throw new ServerSecurityError(
      403,
      "PERMISSION_DENIED",
      `Role "${active.role}" is not permitted to perform "${permission}".`,
    );
  }

  if (targetShopId !== undefined) {
    const isReadPermission =
      permission === "shop:read" ||
      permission === "khata:parse" ||
      permission === "ledger:read" ||
      permission === "ledger:history:read" ||
      permission === "customer:read" ||
      permission === "insights:read";
    requireShopMembership(active, targetShopId, {
      allowFranchiseRead: isReadPermission,
    });
  }

  return active;
}

/**
 * Enforces consumer ledger access and tenant isolation:
 * - `consumer` role may ONLY read their own verified phone number's ledger history (across shops or filtered by shopId).
 * - `super_admin` may query any specified customerPhone across all shops or filtered by shopId.
 * - Non-`super_admin`, non-`consumer` roles (`finance`, `owner`, etc.) are strictly scoped to their own `authContext.shopId`:
 *   - If `requestedShopId` is provided and does not match `authContext.shopId`, rejects with 403 `TENANT_SCOPE_VIOLATION`.
 *   - If `requestedShopId` is omitted, defaults `effectiveShopId` to `authContext.shopId` (rejecting with 403 if `authContext.shopId` is missing).
 */
export function requireConsumerLedgerAccess(
  ctx: ServerAuthContext | undefined | null,
  requestedPhone?: string | null,
  requestedShopId?: string | null,
): {
  authContext: ServerAuthContext;
  normalizedPhone: string;
  effectiveShopId: string | undefined;
} {
  const active = requirePermission(ctx, "ledger:consumer:read");
  const normalizeDigits = (val: string | null | undefined): string => {
    const digits = (val ?? "").replace(/\D/g, "");
    if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
    if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
    return digits;
  };

  const requestedNormalized = normalizeDigits(requestedPhone);
  const cleanRequestedShopId =
    typeof requestedShopId === "string" ? requestedShopId.trim() : "";

  if (active.role === "consumer") {
    const verifiedPhone = normalizeDigits(active.consumerPhone);
    if (!/^\d{10}$/.test(verifiedPhone)) {
      throw new ServerSecurityError(
        403,
        "CONSUMER_PHONE_UNVERIFIED",
        "A verified 10-digit consumer phone number is required to access your khata history.",
      );
    }
    if (requestedNormalized && requestedNormalized !== verifiedPhone) {
      throw new ServerSecurityError(
        403,
        "CONSUMER_SCOPE_DENIED",
        "Consumers can only access their own historical ledger entries.",
      );
    }
    return {
      authContext: active,
      normalizedPhone: verifiedPhone,
      effectiveShopId: cleanRequestedShopId || undefined,
    };
  }

  if (!/^\d{10}$/.test(requestedNormalized)) {
    throw new ServerSecurityError(
      400,
      "INVALID_CUSTOMER_PHONE",
      "A valid 10-digit customerPhone query parameter is required.",
    );
  }

  if (active.role === "super_admin") {
    return {
      authContext: active,
      normalizedPhone: requestedNormalized,
      effectiveShopId: cleanRequestedShopId || undefined,
    };
  }

  const assignedShopId =
    typeof active.shopId === "string" ? active.shopId.trim() : "";
  if (!assignedShopId) {
    throw new ServerSecurityError(
      403,
      "TENANT_SCOPE_VIOLATION",
      "Shop scope is required to access consumer ledger entries.",
    );
  }

  if (cleanRequestedShopId && cleanRequestedShopId !== assignedShopId) {
    throw new ServerSecurityError(
      403,
      "TENANT_SCOPE_VIOLATION",
      "You are not authorized to access consumer ledger entries for another shop.",
    );
  }

  return {
    authContext: active,
    normalizedPhone: requestedNormalized,
    effectiveShopId: assignedShopId,
  };
}

// ----------------------------------------------------------------------------
// Express Middleware Helpers
// ----------------------------------------------------------------------------

export function withPermission(
  permission: PlatformPermission,
  extractShopId?: (req: Request) => string | undefined,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      const ctx = (req as AuthenticatedRequest).authContext;
      const targetShopId = extractShopId ? extractShopId(req) : undefined;
      requirePermission(ctx, permission, targetShopId);
      next();
    } catch (error) {
      sendSafeError(res, error);
    }
  };
}

export function withShopOwner(
  extractShopId: (req: Request) => string | undefined,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      const ctx = (req as AuthenticatedRequest).authContext;
      requireShopOwner(ctx, extractShopId(req));
      next();
    } catch (error) {
      sendSafeError(res, error);
    }
  };
}

export function withPlatformAdmin(options: { superAdminOnly?: boolean } = {}): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      const ctx = (req as AuthenticatedRequest).authContext;
      requirePlatformAdmin(ctx, options);
      next();
    } catch (error) {
      sendSafeError(res, error);
    }
  };
}
