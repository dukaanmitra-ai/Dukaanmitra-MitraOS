import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
  getPermissionsForRole,
  isCrossTenantReadRole,
  isPlatformAdminRole,
  isShopOwnerRole,
  normalizeRoleToCanonical,
  type PlatformPermission,
} from "../../services/adapters/rbac.generated";
import {
  canApproveLedger,
  isServiceAccountActor,
  verifyLedgerApprovalToken,
} from "../../packages/rbac-policy/index";
import type { AuthenticatedRequest, ServerAuthContext } from "./authContext";
import { ServerSecurityError } from "./firebaseAdmin";
import { sendSafeError } from "./guards";

export type { PlatformPermission };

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
  const canonicalRole = normalizeRoleToCanonical(active.role);
  if (options.superAdminOnly) {
    if (canonicalRole !== "super_admin") {
      throw new ServerSecurityError(
        403,
        "FORBIDDEN",
        "Super Admin privileges are required.",
      );
    }
    return active;
  }

  if (!isPlatformAdminRole(active.role)) {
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

  const canonicalRole = normalizeRoleToCanonical(active.role);
  if (canonicalRole === "super_admin") {
    return active;
  }

  if (isCrossTenantReadRole(active.role) && options.allowFranchiseRead) {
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
  const canonicalRole = normalizeRoleToCanonical(member.role);
  if (canonicalRole === "super_admin") {
    return member;
  }
  if (!isShopOwnerRole(member.role)) {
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
  const allowed = getPermissionsForRole(active.role);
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
    const allowCrossTenantFinanceRead =
      normalizeRoleToCanonical(active.role) === "finance" &&
      !active.tenantId &&
      !active.shopId &&
      permission === "ledger:read";
    requireShopMembership(active, targetShopId, {
      allowFranchiseRead: allowCrossTenantFinanceRead,
    });
  }

  return active;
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
