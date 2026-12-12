import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { MvpRole } from "../../services/adapters/types";
import {
  canApproveLedger,
  isServiceAccountActor,
  verifyLedgerApprovalToken,
} from "../../packages/rbac-policy/index";
import type { AuthenticatedRequest, ServerAuthContext } from "./authContext";
import { ServerSecurityError } from "./firebaseAdmin";
import { sendSafeError } from "./guards";

export type PlatformPermission =
  | "shop:read"
  | "shop:update"
  | "shop:delete"
  | "khata:parse"
  | "ledger:read"
  | "ledger:propose"
  | "ledger:write"
  | "ledger:history:read"
  | "ledger:consumer:read"
  | "ledger:approve"
  | "customer:read"
  | "customer:write"
  | "insights:read"
  | "insights:delete"
  | "ai:invoke"
  | "ai:approve_action"
  | "whatsapp:send"
  | "billing:manage"
  | "billing:invoice_read"
  | "billing:invoice_write"
  | "mrr:read"
  | "mrr:write"
  | "sales:metrics"
  | "fulfillment:manage"
  | "admin:metrics"
  | "admin:shops"
  | "claims:sync";

/**
 * 5-Tier RBAC + Legacy & Consumer Permission Matrix:
 * - Canonical 5-tier roles: super_admin, finance, sales_rep, delivery_lead, client
 * - Extended khata / legacy / consumer roles: operations, support, developer, owner, staff, franchise_admin, consumer
 */
export const ROLE_PERMISSIONS: Readonly<Record<MvpRole, ReadonlySet<PlatformPermission>>> = {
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
  owner: new Set<PlatformPermission>([
    "shop:read",
    "shop:update",
    "khata:parse",
    "ledger:read",
    "ledger:propose",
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
    "ledger:propose",
    "ledger:write",
    "ledger:history:read",
    "ledger:consumer:read",
    "ledger:approve",
    "customer:read",
    "customer:write",
    "insights:read",
    "insights:delete",
    "ai:invoke",
    "ai:approve_action",
    "whatsapp:send",
    "billing:manage",
    "billing:invoice_read",
    "billing:invoice_write",
    "mrr:read",
    "mrr:write",
    "sales:metrics",
    "fulfillment:manage",
    "admin:metrics",
    "admin:shops",
    "claims:sync",
  ]),
  finance: new Set<PlatformPermission>([
    "shop:read",
    "khata:parse",
    "ledger:read",
    "ledger:propose",
    "ledger:write",
    "ledger:history:read",
    "ledger:consumer:read",
    "ledger:approve",
    "customer:read",
    "customer:write",
    "insights:read",
    "ai:invoke",
    "ai:approve_action",
    "billing:manage",
    "billing:invoice_read",
    "billing:invoice_write",
    "mrr:read",
    "mrr:write",
    "admin:metrics",
    "admin:shops",
  ]),
  sales_rep: new Set<PlatformPermission>([
    "shop:read",
    "customer:read",
    "insights:read",
    "mrr:read",
    "sales:metrics",
    "admin:metrics",
  ]),
  delivery_lead: new Set<PlatformPermission>([
    "shop:read",
    "customer:read",
    "insights:read",
    "fulfillment:manage",
  ]),
  client: new Set<PlatformPermission>([
    "shop:read",
    "shop:update",
    "khata:parse",
    "ledger:read",
    "ledger:propose",
    "ledger:history:read",
    "ledger:consumer:read",
    "customer:read",
    "customer:write",
    "insights:read",
    "insights:delete",
    "ai:invoke",
    "whatsapp:send",
    "billing:manage",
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

  if (active.role !== "super_admin" && active.role !== "finance") {
    throw new ServerSecurityError(
      403,
      "FORBIDDEN",
      "Super Admin or Finance privileges are required.",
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

  const assignedTenant = active.tenantId ?? active.shopId;
  if (!assignedTenant || assignedTenant !== cleanShopId) {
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
  if (member.role !== "client") {
    throw new ServerSecurityError(
      403,
      "CLIENT_OWNER_ROLE_REQUIRED",
      "Only the shop client owner or super_admin can perform this action.",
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

/**
 * Enforces mandatory human `super_admin` or `finance` sign-off for financial
 * ledger mutations and blocks AI/n8n service accounts from self-approving.
 */
export function requireLedgerApproval(
  ctx: ServerAuthContext | undefined | null,
  targetShopId: string | undefined | null,
  approvalToken?: string | null,
  options?: { secret?: string },
): ServerAuthContext {
  const active = requireActiveUser(ctx);
  const cleanShopId = typeof targetShopId === "string" ? targetShopId.trim() : "";
  if (!cleanShopId) {
    throw new ServerSecurityError(400, "INVALID_SHOP_ID", "A valid shopId is required.");
  }

  if (isServiceAccountActor(active.uid) || !canApproveLedger(active.role, active.uid)) {
    throw new ServerSecurityError(
      403,
      "LEDGER_APPROVAL_REQUIRED",
      "Financial ledger mutations require a verified human super_admin or finance sign-off.",
    );
  }

  requireShopMembership(active, cleanShopId);

  if (approvalToken !== undefined) {
    const check = verifyLedgerApprovalToken(approvalToken, cleanShopId, options);
    if (!check.valid) {
      throw new ServerSecurityError(403, "INVALID_APPROVAL_TOKEN", check.reason);
    }
    if (check.payload.approverUid !== active.uid || check.payload.approverRole !== active.role) {
      throw new ServerSecurityError(
        403,
        "APPROVAL_MISMATCH",
        "Ledger approval token does not match the authenticated approver.",
      );
    }
  }

  return active;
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

  if (
    (permission === "ledger:write" || permission === "ledger:approve") &&
    isServiceAccountActor(active.uid)
  ) {
    throw new ServerSecurityError(
      403,
      "SERVICE_ACCOUNT_FORBIDDEN",
      "Automated AI/n8n service accounts cannot hold ledger approval or direct write rights.",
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

  const rawAssignedShopId = active.tenantId ?? active.shopId;
  const assignedShopId =
    typeof rawAssignedShopId === "string" ? rawAssignedShopId.trim() : "";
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
