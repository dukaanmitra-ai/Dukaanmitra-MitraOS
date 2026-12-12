import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import type { DecodedIdToken } from "firebase-admin/auth";
import {
  buildCustomClaims,
  canApproveLedger,
  createLedgerApprovalToken,
  hasPermission,
  isServiceAccountActor,
  MAX_CLAIMS_BYTES,
  TIER_VERSION,
  verifyClaimsPayload,
  verifyLedgerApprovalToken,
} from "../../packages/rbac-policy/index";
import { migrateLegacyUserRecord } from "../../packages/rbac-policy/migrate-roles";
import { verifyBearerAuthContext, type AuthVerificationDeps } from "../../server/security/authContext";
import {
  requireLedgerApproval,
  requirePermission,
} from "../../server/security/authorization";
import { syncMitraOsCustomClaims } from "../../server/security/claimsSync";
import { ServerSecurityError } from "../../server/security/firebaseAdmin";

const TEST_SECRET = "vitest-ledger-approval-secret-2026";

describe("5-Tier RBAC SDK, Firebase Custom Claims & Ledger Sign-Off", () => {
  it("builds minimal <1000-byte Firebase custom claims with exact 4 keys", () => {
    const claims = buildCustomClaims({
      uid: "fin_user_1",
      role: "finance",
      tenantId: "shop_42",
      status: "active",
    });

    expect(Object.keys(claims).sort()).toEqual(["role", "status", "tenantId", "tierVersion"]);
    expect(claims.tierVersion).toBe(TIER_VERSION);
    expect(Buffer.byteLength(JSON.stringify(claims), "utf8")).toBeLessThan(MAX_CLAIMS_BYTES);

    const verified = verifyClaimsPayload(claims as unknown as Record<string, unknown>);
    expect(verified.valid).toBe(true);
  });

  it("blocks AI/n8n service accounts from holding finance or super_admin claims", () => {
    expect(isServiceAccountActor("n8n_ledger_sync")).toBe(true);
    expect(isServiceAccountActor("ai_copilot_agent")).toBe(true);
    expect(isServiceAccountActor("human_finance_1")).toBe(false);

    expect(canApproveLedger("finance", "n8n_ledger_sync")).toBe(false);
    expect(canApproveLedger("super_admin", "ai_copilot_agent")).toBe(false);
    expect(canApproveLedger("finance", "human_finance_1")).toBe(true);
    expect(canApproveLedger("super_admin", "human_admin_1")).toBe(true);

    expect(() =>
      buildCustomClaims({ uid: "n8n_auto", role: "finance", tenantId: "shop_1" }),
    ).toThrow(/Service account/i);
  });

  it("migrates legacy roles (owner, staff, franchise_admin, manager, viewer) without locking out active merchants", () => {
    const ownerMigrated = migrateLegacyUserRecord({
      uid: "u_owner",
      role: "owner",
      shopId: "shop_1",
      status: "active",
    });
    expect(ownerMigrated.role).toBe("client");
    expect(ownerMigrated.status).toBe("active");
    expect(ownerMigrated.tenantId).toBe("shop_1");

    expect(migrateLegacyUserRecord({ uid: "u_staff", role: "staff", shopId: "shop_1" }).role).toBe("client");
    expect(migrateLegacyUserRecord({ uid: "u_mgr", role: "manager", shopId: "shop_1" }).role).toBe("client");
    expect(migrateLegacyUserRecord({ uid: "u_view", role: "viewer", shopId: "shop_1" }).role).toBe("client");
    expect(migrateLegacyUserRecord({ uid: "u_fa", role: "franchise_admin", shopId: "shop_1" }).role).toBe("sales_rep");
  });

  it("syncs authoritative users/{uid} into Firebase Auth custom claims via server-only flow", async () => {
    let writtenClaims: Record<string, unknown> | null = null;
    const synced = await syncMitraOsCustomClaims("fin_1", {
      getUserDoc: async () => ({
        role: "finance",
        shopId: "shop_100",
        status: "active",
      }),
      setCustomUserClaims: async (_uid, claims) => {
        writtenClaims = { ...claims };
      },
      updateUserSyncMetadata: async () => undefined,
    });

    expect(synced).toEqual({
      role: "finance",
      tenantId: "shop_100",
      status: "active",
      tierVersion: 1,
    });
    expect(writtenClaims).toEqual(synced);
  });

  it("enforces 5-tier permission matrix and tenant isolation in MitraOS authorization.ts", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const deps: AuthVerificationDeps = {
      verifyIdToken: async (tok) => {
        if (tok === "sales_tok") {
          return {
            uid: "sales_1",
            email: "sales@dm.in",
            auth_time: nowSec - 10,
            exp: nowSec + 3600,
            role: "sales_rep",
            tenantId: "shop_A",
            status: "active",
            tierVersion: 1,
          } as unknown as DecodedIdToken;
        }
        if (tok === "delivery_tok") {
          return {
            uid: "del_1",
            email: "del@dm.in",
            auth_time: nowSec - 10,
            exp: nowSec + 3600,
            role: "delivery_lead",
            tenantId: "shop_A",
            status: "active",
            tierVersion: 1,
          } as unknown as DecodedIdToken;
        }
        if (tok === "finance_tok") {
          return {
            uid: "fin_1",
            email: "fin@dm.in",
            auth_time: nowSec - 10,
            exp: nowSec + 3600,
            role: "finance",
            tenantId: "shop_A",
            status: "active",
            tierVersion: 1,
          } as unknown as DecodedIdToken;
        }
        if (tok === "client_tok") {
          return {
            uid: "cli_1",
            email: "cli@dm.in",
            auth_time: nowSec - 10,
            exp: nowSec + 3600,
            role: "client",
            tenantId: "shop_A",
            status: "active",
            tierVersion: 1,
          } as unknown as DecodedIdToken;
        }
        throw new Error("invalid");
      },
      loadUserProfile: async () => null,
    };

    const salesCtx = await verifyBearerAuthContext("Bearer sales_tok", { deps });
    const deliveryCtx = await verifyBearerAuthContext("Bearer delivery_tok", { deps });
    const financeCtx = await verifyBearerAuthContext("Bearer finance_tok", { deps });
    const clientCtx = await verifyBearerAuthContext("Bearer client_tok", { deps });

    // sales_rep can view sales:metrics on assigned shop, CANNOT read/write ledger or cross-tenant
    expect(() => requirePermission(salesCtx, "sales:metrics", "shop_A")).not.toThrow();
    expect(() => requirePermission(salesCtx, "ledger:read", "shop_A")).toThrow(ServerSecurityError);
    expect(() => requirePermission(salesCtx, "shop:read", "shop_B")).toThrow(ServerSecurityError);

    // delivery_lead can manage fulfillment on assigned shop, CANNOT read/write ledger
    expect(() => requirePermission(deliveryCtx, "fulfillment:manage", "shop_A")).not.toThrow();
    expect(() => requirePermission(deliveryCtx, "ledger:read", "shop_A")).toThrow(ServerSecurityError);

    // client can propose ledger entries on assigned shop, CANNOT approve ledger mutations
    expect(() => requirePermission(clientCtx, "ledger:propose", "shop_A")).not.toThrow();
    expect(() => requireLedgerApproval(clientCtx, "shop_A")).toThrow(ServerSecurityError);

    // finance user with valid signed approval token CAN approve ledger on assigned shop, NOT on shop_B
    const token = createLedgerApprovalToken(
      {
        approvalId: "apr_001",
        approverUid: "fin_1",
        approverRole: "finance",
        tenantId: "shop_A",
        amount: 2500,
      },
      TEST_SECRET,
    );
    expect(verifyLedgerApprovalToken(token, "shop_A", { secret: TEST_SECRET }).valid).toBe(true);
    expect(() => requireLedgerApproval(financeCtx, "shop_A", token, { secret: TEST_SECRET })).not.toThrow();
    expect(() => requireLedgerApproval(financeCtx, "shop_B", token, { secret: TEST_SECRET })).toThrow(ServerSecurityError);

    // Policy matrix check
    expect(hasPermission("sales_rep", "ledger:read")).toBe(false);
    expect(hasPermission("delivery_lead", "ledger:write")).toBe(false);
    expect(hasPermission("finance", "ledger:approve")).toBe(true);
    expect(hasPermission("super_admin", "ledger:approve")).toBe(true);
  });

  it("enforces 5-tier claim rules across all Firestore rule files without hardcoded admin emails", () => {
    const rulePaths = [
      path.resolve(process.cwd(), "firestore.rules"),
      path.resolve(process.cwd(), "apps/dukaan-in-next/firestore.rules"),
      path.resolve(process.cwd(), "apps/mitra-os-web/firestore.rules"),
    ];

    for (const p of rulePaths) {
      const rules = fs.readFileSync(p, "utf8");
      expect(rules).not.toContain("AMITSHARMA99976@gmail.com");
      expect(rules).not.toContain("franchise_admin");
      expect(rules).toContain("request.auth.token.tierVersion == 1");
      expect(rules).toContain("['super_admin', 'sales_rep', 'delivery_lead', 'finance', 'client']");
      expect(rules).toContain("belongsToTenant");
    }
  });
});
