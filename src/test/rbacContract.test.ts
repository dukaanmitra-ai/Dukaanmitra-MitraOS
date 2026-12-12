import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import type { DecodedIdToken } from "firebase-admin/auth";
import {
  RBAC_CONTRACT,
  resolveCanonicalRole,
  type CanonicalRole,
} from "../../server/security/rbacContract";
import {
  verifyBearerAuthContext,
  type AuthVerificationDeps,
  type AuthoritativeUserDoc,
} from "../../server/security/authContext";
import {
  getRolePermissions,
  requirePermission,
  requirePlatformAdmin,
} from "../../server/security/authorization";

function makeDeps(users: Record<string, AuthoritativeUserDoc>): AuthVerificationDeps {
  return {
    async verifyIdToken(token) {
      return {
        uid: token,
        email: `${token}@dukaanmitra.in`,
        auth_time: Math.floor(Date.now() / 1000) - 60,
        exp: Math.floor(Date.now() / 1000) + 3600,
      } as DecodedIdToken;
    },
    async loadUserProfile(uid) {
      return users[uid] ?? null;
    },
    auditSink: () => undefined,
  };
}

describe("Canonical 5-Tier RBAC Contract (Dukaanmitra-MitraOS)", () => {
  it("defines the exact five canonical product roles and deny-by-default policy", () => {
    expect(RBAC_CONTRACT.version).toBe("1.0.0");
    expect(RBAC_CONTRACT.defaultPolicy).toBe("deny");
    expect(RBAC_CONTRACT.canonicalRoles).toEqual([
      "super_admin",
      "sales_rep",
      "delivery_lead",
      "finance",
      "client",
    ]);
  });

  it("maps every legacy role deterministically to a canonical role and denies unknown roles", () => {
    const expectedLegacyMappings: Record<string, CanonicalRole> = {
      owner: "finance",
      manager: "finance",
      staff: "sales_rep",
      franchise_admin: "finance",
      operations: "delivery_lead",
      support: "sales_rep",
      developer: "super_admin",
      admin: "super_admin",
      customer: "client",
    };

    for (const [legacy, canonical] of Object.entries(expectedLegacyMappings)) {
      expect(resolveCanonicalRole(legacy)).toBe(canonical);
    }

    for (const unknown of ["", "viewer", "guest", "hacker_admin", "bot", null, undefined]) {
      expect(resolveCanonicalRole(unknown)).toBeNull();
    }
  });

  it("enforces five-tier boundaries in authContext and authorization", async () => {
    const deps = makeDeps({
      u_super: { role: "super_admin", status: "active", shopId: null },
      u_finance: { role: "finance", status: "active", shopId: "shop_1" },
      u_delivery: { role: "delivery_lead", status: "active", shopId: "shop_1" },
      u_sales: { role: "sales_rep", status: "active", shopId: "shop_1" },
      u_client: { role: "client", status: "active", shopId: "shop_1" },
      u_unknown: { role: "unknown_tier", status: "active", shopId: "shop_1" },
    });

    const superCtx = await verifyBearerAuthContext("Bearer u_super", { deps });
    const financeCtx = await verifyBearerAuthContext("Bearer u_finance", { deps });
    const deliveryCtx = await verifyBearerAuthContext("Bearer u_delivery", { deps });
    const salesCtx = await verifyBearerAuthContext("Bearer u_sales", { deps });
    const clientCtx = await verifyBearerAuthContext("Bearer u_client", { deps });

    expect(superCtx.canonicalRole).toBe("super_admin");
    expect(financeCtx.canonicalRole).toBe("finance");
    expect(deliveryCtx.canonicalRole).toBe("delivery_lead");
    expect(salesCtx.canonicalRole).toBe("sales_rep");
    expect(clientCtx.canonicalRole).toBe("client");

    await expect(
      verifyBearerAuthContext("Bearer u_unknown", { deps }),
    ).rejects.toMatchObject({ statusCode: 403, code: "INVALID_USER_ROLE" });

    // Only super_admin passes superAdminOnly platform admin check
    expect(() => requirePlatformAdmin(superCtx, { superAdminOnly: true })).not.toThrow();
    for (const nonAdmin of [financeCtx, deliveryCtx, salesCtx, clientCtx]) {
      expect(() => requirePlatformAdmin(nonAdmin, { superAdminOnly: true })).toThrow();
    }

    // Finance and client can manage billing; delivery_lead & sales_rep cannot
    expect(() => requirePermission(financeCtx, "billing:manage", "shop_1")).not.toThrow();
    expect(() => requirePermission(clientCtx, "billing:manage", "shop_1")).not.toThrow();
    expect(() => requirePermission(deliveryCtx, "billing:manage", "shop_1")).toThrow();
    expect(() => requirePermission(salesCtx, "billing:manage", "shop_1")).toThrow();

    // Delivery lead manages fulfillment; sales_rep manages sales metrics; neither can send WhatsApp
    expect(() => requirePermission(deliveryCtx, "fulfillment:manage", "shop_1")).not.toThrow();
    expect(() => requirePermission(salesCtx, "sales:metrics", "shop_1")).not.toThrow();
    expect(() => requirePermission(deliveryCtx, "whatsapp:send", "shop_1")).toThrow();
    expect(() => requirePermission(salesCtx, "whatsapp:send", "shop_1")).toThrow();

    // Client cannot write ledger entries directly
    expect(getRolePermissions("client").has("ledger:write")).toBe(false);
    expect(() => requirePermission(clientCtx, "ledger:write", "shop_1")).toThrow();
  });

  it("blocks dm_demo_auth superadmin elevation in LoginPage.tsx and App.tsx", () => {
    const loginSource = fs.readFileSync(
      path.resolve(__dirname, "../../apps/mitra-os-web/components/LoginPage.tsx"),
      "utf-8",
    );
    const appSource = fs.readFileSync(
      path.resolve(__dirname, "../../apps/mitra-os-web/App.tsx"),
      "utf-8",
    );

    expect(loginSource).not.toContain('handleInstantDemoLogin("superadmin")');
    expect(loginSource).not.toContain("usr_demo_admin_1");
    expect(appSource).not.toContain("role?.role || demoAuth?.role");
    expect(appSource).toContain("isVerifiedSuperAdmin");
  });

  it("enforces canonical five-tier roles in firestore.rules", () => {
    const rules = fs.readFileSync(
      path.resolve(__dirname, "../../firestore.rules"),
      "utf-8",
    );
    expect(rules).toContain("function hasValidClaims()");
    expect(rules).toContain("'super_admin'");
    expect(rules).toContain("'finance'");
    expect(rules).toContain("'delivery_lead'");
    expect(rules).toContain("'sales_rep'");
    expect(rules).toContain("'client'");
  });
});
