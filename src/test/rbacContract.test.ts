import crypto from "crypto";
import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { describe, expect, it } from "vitest";
import type { DecodedIdToken } from "firebase-admin/auth";
import {
  CANONICAL_ROLES,
  DEFAULT_SELF_REGISTRATION_ROLE,
  LEGACY_ROLE_ALIASES,
  normalizeRoleToCanonical,
  type CanonicalRole,
} from "../../services/adapters/rbac.generated";
import {
  parseMvpRole,
  mapMvpRoleToLegacyRole,
} from "../../services/adapters/mappers";
import {
  assertAdminAccess,
  assertShopAccess,
  evaluateUserSession,
} from "../../services/adapters/authAdapter";
import {
  verifyBearerAuthContext,
  type AuthVerificationDeps,
  type ServerAuthContext,
} from "../../server/security/authContext";
import {
  requirePermission,
  requirePlatformAdmin,
  requireShopMembership,
  requireShopOwner,
} from "../../server/security/authorization";
import { authorizeAndExecuteAiTool } from "../../server/security/aiMcpGuard";
import {
  verifySignedCoreContext,
  requireStoreAccess,
  type CoreAuthenticatedRequest,
} from "../../apps/core-engine/src/api/middleware/auth.middleware";

const CORE_SECRET = "test-core-engine-secret-rbac-contract";

function signCoreContext(payload: Record<string, unknown>): {
  encoded: string;
  sig: string;
} {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", CORE_SECRET)
    .update(encoded)
    .digest("hex");
  return { encoded, sig };
}

function makeAuthDepsForRole(role: string, shopId: string | null = "shop_A"): AuthVerificationDeps {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    async verifyIdToken() {
      return {
        uid: `uid_${role}`,
        email: `${role}@dukaanmitra.in`,
        auth_time: nowSec - 30,
        exp: nowSec + 3600,
      } as DecodedIdToken;
    },
    async loadUserProfile(uid) {
      return {
        uid,
        email: `${role}@dukaanmitra.in`,
        role,
        status: "active",
        shopId,
      };
    },
    auditSink: () => undefined,
  };
}

function runExpressMiddleware(
  mw: ReturnType<typeof requireStoreAccess>,
  ctx: NonNullable<CoreAuthenticatedRequest["coreAuth"]>,
  storeId: string,
): { status: number; body?: unknown; calledNext: boolean } {
  let calledNext = false;
  let status = 200;
  let body: unknown;
  const req = {
    coreAuth: ctx,
    params: { storeId },
  } as unknown as CoreAuthenticatedRequest;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as never;

  mw(req, res, () => {
    calledNext = true;
  });
  return { status, body, calledNext };
}

describe("Canonical 5-Tier RBAC Cross-Service Contract", () => {
  it("defines the exact 5 canonical tiers and legacy alias table", () => {
    expect([...CANONICAL_ROLES]).toEqual([
      "super_admin",
      "sales_rep",
      "delivery_lead",
      "finance",
      "client",
    ]);
    expect(DEFAULT_SELF_REGISTRATION_ROLE).toBe("client");

    expect(LEGACY_ROLE_ALIASES).toMatchObject({
      owner: "client",
      staff: "client",
      manager: "delivery_lead",
      franchise_admin: "sales_rep",
      operator: "delivery_lead",
      merchant: "client",
      superadmin: "super_admin",
    });

    for (const [alias, canonical] of Object.entries(LEGACY_ROLE_ALIASES)) {
      expect(normalizeRoleToCanonical(alias)).toBe(canonical);
    }
    expect(normalizeRoleToCanonical("unknown_role")).toBeNull();
    expect(normalizeRoleToCanonical("")).toBeNull();
  });

  it("accepts all 5 canonical roles consistently across Adapters, Express, and Core Engine", async () => {
    for (const role of CANONICAL_ROLES) {
      // 1. Frontend Adapters
      expect(parseMvpRole(role)).toBe(role);
      const session = evaluateUserSession({
        uid: `uid_${role}`,
        rawUserDoc: {
          email: `${role}@dukaanmitra.in`,
          role,
          status: "active",
          shopId: role === "client" ? "shop_A" : null,
        },
        authTimeMs: Date.now() - 5000,
      });
      expect(session.role).toBe(role);

      // 2. Express AuthContext
      const expressCtx = await verifyBearerAuthContext("Bearer tok_valid", {
        deps: makeAuthDepsForRole(role, role === "client" ? "shop_A" : null),
      });
      expect(expressCtx.role).toBe(role);
      expect(expressCtx.canonicalRole).toBe(role);

      // 3. Core Engine Signed Context
      const { encoded, sig } = signCoreContext({
        uid: `uid_${role}`,
        role,
        shopId: role === "client" ? "shop_A" : null,
        exp: Math.floor(Date.now() / 1000) + 60,
      });
      const coreCtx = verifySignedCoreContext(encoded, sig, CORE_SECRET);
      expect(coreCtx).not.toBeNull();
      expect(coreCtx!.role).toBe(role);
      expect(coreCtx!.canonicalRole).toBe(role);
    }
  });

  it("fails closed for unknown or missing roles across all TypeScript boundaries", async () => {
    expect(() => parseMvpRole("rogue_role")).toThrow();
    await expect(
      verifyBearerAuthContext("Bearer tok", {
        deps: makeAuthDepsForRole("rogue_role"),
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "INVALID_USER_ROLE" });

    const { encoded, sig } = signCoreContext({
      uid: "u1",
      role: "rogue_role",
      shopId: "shop_A",
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    expect(verifySignedCoreContext(encoded, sig, CORE_SECRET)).toBeNull();
  });

  it("enforces finance scenario: allows ledger read, GSTR-2B, and PO approvals; blocks shop mutations", async () => {
    const financeCtx: ServerAuthContext = await verifyBearerAuthContext("Bearer tok_fin", {
      deps: makeAuthDepsForRole("finance", null),
    });

    // Express permissions
    expect(() => requirePermission(financeCtx, "ledger:read", "shop_A")).not.toThrow();
    expect(() => requirePermission(financeCtx, "ai:approve_action")).not.toThrow();
    expect(() => requirePermission(financeCtx, "billing:manage")).not.toThrow();
    expect(() => requirePermission(financeCtx, "shop:update", "shop_A")).toThrow();
    expect(() => requirePermission(financeCtx, "shop:delete", "shop_A")).toThrow();
    expect(() => requirePermission(financeCtx, "ledger:write", "shop_A")).toThrow();
    expect(() => requirePlatformAdmin(financeCtx)).not.toThrow();
    expect(() => requirePlatformAdmin(financeCtx, { superAdminOnly: true })).toThrow();

    // Express AI/MCP guard
    const gstr = await authorizeAndExecuteAiTool({
      authContext: financeCtx,
      targetShopId: "shop_A",
      toolName: "reconcile_gstr2b",
      rawArguments: { purchase_register: [], gstr2b_records: [] },
      auditSink: () => undefined,
    });
    expect(gstr.status).toBe("executed");

    const approve = await authorizeAndExecuteAiTool({
      authContext: financeCtx,
      targetShopId: "shop_A",
      toolName: "approve_purchase_order",
      rawArguments: { order_id: "po_101", action: "approve" },
      verifiedHumanApproval: true,
      auditSink: () => undefined,
    });
    expect(approve.status).toBe("executed");

    await expect(
      authorizeAndExecuteAiTool({
        authContext: financeCtx,
        targetShopId: "shop_A",
        toolName: "create_purchase_order_draft",
        rawArguments: {
          supplier_name: "Test",
          items: [{ product_id: "p1", quantity: 1, unit_cost: 10 }],
        },
        auditSink: () => undefined,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // Core Engine: finance can read across stores, denied on store mutations
    const { encoded, sig } = signCoreContext({
      uid: "uid_finance",
      role: "finance",
      shopId: null,
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const coreCtx = verifySignedCoreContext(encoded, sig, CORE_SECRET)!;

    const readRes = runExpressMiddleware(
      requireStoreAccess((r) => r.params.storeId, { allowFranchiseRead: true }),
      coreCtx,
      "shop_A",
    );
    expect(readRes.calledNext).toBe(true);

    const mutateRes = runExpressMiddleware(
      requireStoreAccess((r) => r.params.storeId, { requireOwner: true }),
      coreCtx,
      "shop_A",
    );
    expect(mutateRes.calledNext).toBe(false);
    expect(mutateRes.status).toBe(403);
  });

  it("enforces client least-privilege tenant isolation and blocks admin access", async () => {
    const clientCtx = await verifyBearerAuthContext("Bearer tok_client", {
      deps: makeAuthDepsForRole("client", "shop_A"),
    });

    expect(() => requireShopMembership(clientCtx, "shop_A")).not.toThrow();
    expect(() => requireShopMembership(clientCtx, "shop_B")).toThrow();
    expect(() => requireShopOwner(clientCtx, "shop_A", "uid_client")).not.toThrow();
    expect(() => requirePlatformAdmin(clientCtx)).toThrow();

    const session = evaluateUserSession({
      uid: "uid_client",
      rawUserDoc: { email: "m@shop.in", role: "client", status: "active", shopId: "shop_A" },
      authTimeMs: Date.now() - 5000,
    });
    expect(mapMvpRoleToLegacyRole("client")).toBe("merchant");
    expect(() => assertShopAccess(session, "shop_A", { requireOwner: true })).not.toThrow();
    expect(() => assertShopAccess(session, "shop_B")).toThrow();
    expect(() => assertAdminAccess(session)).toThrow();
  });

  it("enforces Firestore rules client-only self-registration and canonical helpers", () => {
    for (const relPath of ["firestore.rules", "apps/dukaan-in-next/firestore.rules"]) {
      const content = fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
      expect(content).toContain("function canonicalRole(role)");
      expect(content).toContain("function isFinance()");
      expect(content).toContain("function isSalesRep()");
      expect(content).toContain("function isDeliveryLead()");
      expect(content).toContain("function isValidSelfRegistrationRole(role)");
      expect(content).toContain("return role == 'client';");
      expect(content).toContain("isValidSelfRegistrationRole(data.role)");
      expect(content).not.toMatch(/data\.role\s*==\s*['"]owner['"]/);
    }
  });

  it("passes deterministic RBAC schema-sync generator --check verification", () => {
    const output = execFileSync("node", ["scripts/generate-rbac.mjs", "--check"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(output).toContain("RBAC schema-sync verification PASSED");
  });
});
