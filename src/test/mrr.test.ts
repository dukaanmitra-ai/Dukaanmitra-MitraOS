import http from "http";
import type { AddressInfo } from "net";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { DecodedIdToken } from "firebase-admin/auth";
import {
  buildTrendPointFromSummary,
  computeMrrGrowthPct,
  computeMrrMovement,
  computeMrrSummary,
  emptyPlanBreakdown,
  normalizeToMonthlyMrr,
  resolveEffectiveMerchantMrr,
  type MerchantMrrRecord,
  type MrrTrendPoint,
} from "../../shared/mrrContract";
import { createTestApiApp, type ApiRouterDeps } from "../../server/apiRouter";
import type {
  AuthoritativeUserDoc,
  AuthVerificationDeps,
} from "../../server/security/authContext";
import {
  createInMemoryMrrPersistence,
  type MrrPersistenceAdapter,
} from "../../server/security/mrr";
import type { AuditRecordInput, AuditSink } from "../../server/security/guards";
import { AdminDashboard } from "../../components/AdminDashboard";
import type { AuthSession, MvpRole } from "../../services/adapters/types";

// ============================================================================
// Test Helpers
// ============================================================================

interface TestServerHandle {
  baseUrl: string;
  close: () => Promise<void>;
}

const activeServers: TestServerHandle[] = [];

async function startTestServer(deps: ApiRouterDeps): Promise<TestServerHandle> {
  const app = createTestApiApp(deps);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const handle: TestServerHandle = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
  activeServers.push(handle);
  return handle;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close();
  }
});

const FIXED_NOW_MS = Date.UTC(2026, 11, 11, 12, 0, 0); // 2026-12-11

function buildAuthDeps(): AuthVerificationDeps {
  const roles: MvpRole[] = [
    "super_admin",
    "finance",
    "operations",
    "support",
    "developer",
    "franchise_admin",
    "owner",
    "staff",
  ];

  const tokens: Record<string, { uid: string; email: string; auth_time: number }> = {};
  const users: Record<string, AuthoritativeUserDoc> = {};

  for (const role of roles) {
    const uid = `uid-${role}`;
    tokens[`tok-${role}`] = {
      uid,
      email: `${role}@dukaanmitra.in`,
      auth_time: Math.floor(FIXED_NOW_MS / 1000) - 60,
    };
    users[uid] = {
      uid,
      email: `${role}@dukaanmitra.in`,
      role,
      status: "active",
      shopId: role === "owner" || role === "staff" ? "shop-alpha" : null,
    };
  }

  tokens["tok-suspended"] = {
    uid: "uid-suspended",
    email: "suspended@dukaanmitra.in",
    auth_time: Math.floor(FIXED_NOW_MS / 1000) - 60,
  };
  users["uid-suspended"] = {
    uid: "uid-suspended",
    email: "suspended@dukaanmitra.in",
    role: "finance",
    status: "suspended",
    shopId: null,
  };

  return {
    async verifyIdToken(idToken) {
      const entry = tokens[idToken];
      if (!entry) {
        const err = new Error("invalid token") as Error & { code?: string };
        err.code = "auth/argument-error";
        throw err;
      }
      return {
        uid: entry.uid,
        email: entry.email,
        auth_time: entry.auth_time,
        exp: Math.floor(FIXED_NOW_MS / 1000) + 3600,
      } as DecodedIdToken;
    },
    async loadUserProfile(uid) {
      return users[uid] ?? null;
    },
    nowMs: () => FIXED_NOW_MS,
  };
}

function seedMerchants(): MerchantMrrRecord[] {
  return [
    {
      shopId: "shop-alpha",
      name: "Sharma Kirana Store",
      ownerId: "uid-owner",
      phone: "9876543210",
      whatsapp: "+919876543210",
      plan: "pro",
      status: "active",
      mrr: 4999,
      billingCycle: "monthly",
      paidTillMs: FIXED_NOW_MS + 30 * 86_400_000,
      trialEndsAtMs: null,
      totalRecoveryInr: 42000,
      totalEntries: 120,
      invoiceCount: 3,
      lastInvoiceStatus: "paid",
      createdAtMs: FIXED_NOW_MS - 90 * 86_400_000,
      updatedAtMs: FIXED_NOW_MS - 2 * 86_400_000,
    },
    {
      shopId: "shop-beta",
      name: "Gupta Medical Hall",
      ownerId: "uid-owner-2",
      phone: "9876543211",
      whatsapp: "+919876543211",
      plan: "basic",
      status: "active",
      mrr: 1999,
      billingCycle: "monthly",
      paidTillMs: FIXED_NOW_MS + 20 * 86_400_000,
      trialEndsAtMs: null,
      totalRecoveryInr: 18500,
      totalEntries: 65,
      invoiceCount: 2,
      lastInvoiceStatus: "paid",
      createdAtMs: FIXED_NOW_MS - 60 * 86_400_000,
      updatedAtMs: FIXED_NOW_MS - 5 * 86_400_000,
    },
    {
      shopId: "shop-gamma",
      name: "Verma Electronics",
      ownerId: "uid-owner-3",
      phone: "9876543212",
      whatsapp: "+919876543212",
      plan: "free",
      status: "trial",
      mrr: 0,
      billingCycle: "monthly",
      paidTillMs: null,
      trialEndsAtMs: FIXED_NOW_MS + 7 * 86_400_000,
      totalRecoveryInr: 3200,
      totalEntries: 14,
      invoiceCount: 0,
      lastInvoiceStatus: null,
      createdAtMs: FIXED_NOW_MS - 7 * 86_400_000,
      updatedAtMs: FIXED_NOW_MS - 1 * 86_400_000,
    },
    {
      shopId: "shop-delta",
      name: "Old Churned Mart",
      ownerId: "uid-owner-4",
      phone: "9876543213",
      whatsapp: "+919876543213",
      plan: "pro",
      status: "cancelled",
      mrr: 4999, // Deliberately stale MRR on cancelled shop to verify exclusion!
      billingCycle: "monthly",
      paidTillMs: null,
      trialEndsAtMs: null,
      totalRecoveryInr: 5000,
      totalEntries: 20,
      invoiceCount: 1,
      lastInvoiceStatus: "refunded",
      createdAtMs: FIXED_NOW_MS - 120 * 86_400_000,
      updatedAtMs: FIXED_NOW_MS - 15 * 86_400_000,
    },
  ];
}

function seedHistoricalTrends(): MrrTrendPoint[] {
  const octByPlan = emptyPlanBreakdown();
  octByPlan.basic = { shops: 1, mrr: 1999 };
  const novByPlan = emptyPlanBreakdown();
  novByPlan.basic = { shops: 1, mrr: 1999 };
  novByPlan.pro = { shops: 1, mrr: 4999 };

  return [
    {
      period: "2026-10",
      mrr: 1999,
      arr: 1999 * 12,
      arpu: 1999,
      newMrr: 1999,
      expansionMrr: 0,
      contractionMrr: 0,
      churnedMrr: 0,
      netNewMrr: 1999,
      activeSubscriptions: 1,
      activeTrials: 2,
      churnedShops: 0,
      totalShops: 3,
      mrrByPlan: octByPlan,
    },
    {
      period: "2026-11",
      mrr: 6998,
      arr: 6998 * 12,
      arpu: 3499,
      newMrr: 4999,
      expansionMrr: 0,
      contractionMrr: 0,
      churnedMrr: 0,
      netNewMrr: 4999,
      activeSubscriptions: 2,
      activeTrials: 1,
      churnedShops: 1,
      totalShops: 4,
      mrrByPlan: novByPlan,
    },
  ];
}

function createTestMrrPersistence(): MrrPersistenceAdapter {
  return createInMemoryMrrPersistence({
    merchants: seedMerchants(),
    trends: seedHistoricalTrends(),
  });
}

function makeSession(role: MvpRole): AuthSession {
  return {
    uid: `uid-${role}`,
    email: `${role}@dukaanmitra.in`,
    role,
    legacyRole:
      role === "super_admin" ||
      role === "finance" ||
      role === "operations" ||
      role === "franchise_admin"
        ? "superadmin"
        : "merchant",
    status: "active",
    shopId: role === "owner" || role === "staff" ? "shop-alpha" : null,
    authTimeMs: FIXED_NOW_MS - 60_000,
    sessionRevokedAtMs: null,
    canManageShop: role === "owner" || role === "super_admin",
    canAccessAdmin:
      role === "super_admin" ||
      role === "finance" ||
      role === "operations" ||
      role === "franchise_admin",
  };
}

// ============================================================================
// 1. Unit Tests: MRR Calculations, Normalization & Edge Cases
// ============================================================================

describe("Unified MRR Contract & Calculation Engine", () => {
  it("counts only active paid subscriptions toward MRR and excludes trial/cancelled/suspended shops", () => {
    const summary = computeMrrSummary(seedMerchants(), {
      period: "2026-12",
      nowMs: FIXED_NOW_MS,
    });

    // shop-alpha (4999 active) + shop-beta (1999 active) = 6998; shop-delta (cancelled) is excluded!
    expect(summary.mrr).toBe(6998);
    expect(summary.arr).toBe(6998 * 12);
    expect(summary.arpu).toBe(3499);
    expect(summary.activeSubscriptions).toBe(2);
    expect(summary.activeTrials).toBe(1);
    expect(summary.churnedShops).toBe(1);
    expect(summary.totalShops).toBe(4);
    expect(summary.trialToPaidConversionRate).toBe(50);
    expect(summary.mrrByPlan.pro).toEqual({ shops: 1, mrr: 4999 });
    expect(summary.mrrByPlan.basic).toEqual({ shops: 1, mrr: 1999 });
    expect(summary.mrrByPlan.free).toEqual({ shops: 0, mrr: 0 });
  });

  it("handles zero merchants cleanly without NaN or Infinity", () => {
    const summary = computeMrrSummary([], { period: "2026-12", nowMs: FIXED_NOW_MS });
    expect(summary.mrr).toBe(0);
    expect(summary.arr).toBe(0);
    expect(summary.arpu).toBe(0);
    expect(summary.trialToPaidConversionRate).toBe(0);
    expect(Number.isFinite(summary.arpu)).toBe(true);
    expect(Number.isFinite(summary.trialToPaidConversionRate)).toBe(true);
  });

  it("normalizes monthly, quarterly, and annual billing cycles accurately", () => {
    expect(normalizeToMonthlyMrr(4999, "monthly")).toBe(4999);
    expect(normalizeToMonthlyMrr(15000, "quarterly")).toBe(5000);
    expect(normalizeToMonthlyMrr(60000, "annual")).toBe(5000);
    expect(normalizeToMonthlyMrr(-100, "monthly")).toBe(0);
    expect(normalizeToMonthlyMrr(Number.NaN, "annual")).toBe(0);
  });

  it("computes New, Expansion, Contraction, and Churned MRR movements accurately", () => {
    expect(computeMrrMovement(0, 4999)).toEqual({
      newMrr: 4999,
      expansionMrr: 0,
      contractionMrr: 0,
      churnedMrr: 0,
      netNewMrr: 4999,
    });
    expect(computeMrrMovement(1999, 4999)).toEqual({
      newMrr: 0,
      expansionMrr: 3000,
      contractionMrr: 0,
      churnedMrr: 0,
      netNewMrr: 3000,
    });
    expect(computeMrrMovement(4999, 1999)).toEqual({
      newMrr: 0,
      expansionMrr: 0,
      contractionMrr: 3000,
      churnedMrr: 0,
      netNewMrr: -3000,
    });
    expect(computeMrrMovement(4999, 0)).toEqual({
      newMrr: 0,
      expansionMrr: 0,
      contractionMrr: 0,
      churnedMrr: 4999,
      netNewMrr: -4999,
    });
  });

  it("resolves effective MRR strictly to 0 for free plan or non-active statuses", () => {
    expect(resolveEffectiveMerchantMrr({ plan: "free", status: "active", explicitMrr: 500 })).toBe(0);
    expect(resolveEffectiveMerchantMrr({ plan: "pro", status: "cancelled", explicitMrr: 4999 })).toBe(0);
    expect(resolveEffectiveMerchantMrr({ plan: "pro", status: "active" })).toBe(4999);
    expect(resolveEffectiveMerchantMrr({ plan: "enterprise", status: "active", explicitMrr: 15000 })).toBe(15000);
  });

  it("computes month-over-month MRR growth percentage safely", () => {
    const trends = seedHistoricalTrends();
    expect(computeMrrGrowthPct(trends)).toBe(250.08);
    expect(computeMrrGrowthPct([trends[0]])).toBe(0);
    const zeroPoint = buildTrendPointFromSummary(computeMrrSummary([], { period: "2026-09" }));
    expect(computeMrrGrowthPct([zeroPoint, trends[0]])).toBe(100);
  });
});

// ============================================================================
// 2. 5-Tier RBAC Boundary & Input Validation HTTP Integration Tests
// ============================================================================

describe("MRR Backend API — 5-Tier RBAC & Input Validation Boundaries", () => {
  it("rejects unauthenticated and suspended requests across all MRR endpoints", async () => {
    const srv = await startTestServer({
      authDeps: buildAuthDeps(),
      mrrPersistence: createTestMrrPersistence(),
      nowMs: () => FIXED_NOW_MS,
    });

    const unauthSummary = await fetch(`${srv.baseUrl}/api/mrr/summary`);
    expect(unauthSummary.status).toBe(401);

    const unauthPatch = await fetch(`${srv.baseUrl}/api/mrr/merchants/shop-gamma`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro", status: "active" }),
    });
    expect(unauthPatch.status).toBe(401);

    const suspendedSummary = await fetch(`${srv.baseUrl}/api/mrr/summary`, {
      headers: { Authorization: "Bearer tok-suspended" },
    });
    expect(suspendedSummary.status).toBe(403);
  });

  it("enforces 5-tier RBAC boundaries across read, write, and invoice endpoints", async () => {
    const srv = await startTestServer({
      authDeps: buildAuthDeps(),
      mrrPersistence: createTestMrrPersistence(),
      nowMs: () => FIXED_NOW_MS,
    });

    // Tier 1 (super_admin) & Tier 2 (finance): full read + write + invoice access
    for (const role of ["super_admin", "finance"] as const) {
      const headers = { Authorization: `Bearer tok-${role}` };
      expect((await fetch(`${srv.baseUrl}/api/mrr/summary`, { headers })).status).toBe(200);
      expect((await fetch(`${srv.baseUrl}/api/mrr/trends?months=6`, { headers })).status).toBe(200);
      expect((await fetch(`${srv.baseUrl}/api/mrr/merchants`, { headers })).status).toBe(200);
      expect((await fetch(`${srv.baseUrl}/api/mrr/invoices`, { headers })).status).toBe(200);
    }

    // Tier 3 (operations) & Legacy (franchise_admin): read-only MRR, denied mutations & invoices
    for (const role of ["operations", "franchise_admin"] as const) {
      const headers = {
        Authorization: `Bearer tok-${role}`,
        "Content-Type": "application/json",
      };
      expect((await fetch(`${srv.baseUrl}/api/mrr/summary`, { headers })).status).toBe(200);
      expect((await fetch(`${srv.baseUrl}/api/mrr/trends?months=6`, { headers })).status).toBe(200);
      expect((await fetch(`${srv.baseUrl}/api/mrr/merchants`, { headers })).status).toBe(200);

      // Denied sensitive financial mutations & invoices
      expect(
        (
          await fetch(`${srv.baseUrl}/api/mrr/merchants/shop-gamma`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ plan: "pro", status: "active" }),
          })
        ).status,
      ).toBe(403);
      expect((await fetch(`${srv.baseUrl}/api/mrr/invoices`, { headers })).status).toBe(403);
      expect(
        (
          await fetch(`${srv.baseUrl}/api/mrr/invoices`, {
            method: "POST",
            headers,
            body: JSON.stringify({ shopId: "shop-gamma", plan: "pro", status: "paid" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${srv.baseUrl}/api/mrr/snapshots/recalculate`, {
            method: "POST",
            headers,
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(403);
    }

    // Tier 4 (support), Tier 5 (developer), Legacy (owner, staff): denied ALL platform MRR endpoints
    for (const role of ["support", "developer", "owner", "staff"] as const) {
      const headers = {
        Authorization: `Bearer tok-${role}`,
        "Content-Type": "application/json",
      };
      expect((await fetch(`${srv.baseUrl}/api/mrr/summary`, { headers })).status).toBe(403);
      expect((await fetch(`${srv.baseUrl}/api/mrr/trends?months=6`, { headers })).status).toBe(403);
      expect((await fetch(`${srv.baseUrl}/api/mrr/merchants`, { headers })).status).toBe(403);
      expect((await fetch(`${srv.baseUrl}/api/mrr/invoices`, { headers })).status).toBe(403);
      expect(
        (
          await fetch(`${srv.baseUrl}/api/mrr/merchants/shop-gamma`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ plan: "pro", status: "active" }),
          })
        ).status,
      ).toBe(403);
    }
  });

  it("enforces strict Zod input validation on queries and financial mutations", async () => {
    const srv = await startTestServer({
      authDeps: buildAuthDeps(),
      mrrPersistence: createTestMrrPersistence(),
      nowMs: () => FIXED_NOW_MS,
    });
    const headers = {
      Authorization: "Bearer tok-finance",
      "Content-Type": "application/json",
    };

    // Invalid trends months bounds & date range
    expect((await fetch(`${srv.baseUrl}/api/mrr/trends?months=0`, { headers })).status).toBe(400);
    expect((await fetch(`${srv.baseUrl}/api/mrr/trends?months=37`, { headers })).status).toBe(400);
    expect(
      (
        await fetch(
          `${srv.baseUrl}/api/mrr/trends?startMonth=2026-12&endMonth=2026-10`,
          { headers },
        )
      ).status,
    ).toBe(400);

    // Negative MRR
    expect(
      (
        await fetch(`${srv.baseUrl}/api/mrr/merchants/shop-gamma`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ plan: "pro", status: "active", mrr: -500 }),
        })
      ).status,
    ).toBe(400);

    // Positive MRR on free plan
    expect(
      (
        await fetch(`${srv.baseUrl}/api/mrr/merchants/shop-gamma`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ plan: "free", status: "active", mrr: 1999 }),
        })
      ).status,
    ).toBe(400);

    // Positive MRR on cancelled shop
    expect(
      (
        await fetch(`${srv.baseUrl}/api/mrr/merchants/shop-gamma`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ plan: "pro", status: "cancelled", mrr: 4999 }),
        })
      ).status,
    ).toBe(400);

    // Strict schema rejects unexpected fields (e.g., role escalation attempt)
    expect(
      (
        await fetch(`${srv.baseUrl}/api/mrr/merchants/shop-gamma`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            plan: "pro",
            status: "active",
            role: "super_admin",
          }),
        })
      ).status,
    ).toBe(400);

    // Negative invoice amount
    expect(
      (
        await fetch(`${srv.baseUrl}/api/mrr/invoices`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            shopId: "shop-gamma",
            plan: "pro",
            amountInr: -100,
          }),
        })
      ).status,
    ).toBe(400);
  });
});

// ============================================================================
// 3. End-to-End State Synchronization Integration Tests
// ============================================================================

describe("MRR End-to-End State Synchronization", () => {
  it("synchronizes merchant MRR updates across summary, historical trends, and audit logs", async () => {
    const auditEvents: Array<AuditRecordInput & { timestamp: string }> = [];
    const auditSink: AuditSink = async (event) => {
      auditEvents.push(event);
    };
    const srv = await startTestServer({
      authDeps: buildAuthDeps(),
      mrrPersistence: createTestMrrPersistence(),
      auditSink,
      nowMs: () => FIXED_NOW_MS,
    });
    const headers = {
      Authorization: "Bearer tok-finance",
      "Content-Type": "application/json",
    };

    // 1. Convert shop-gamma from trial (₹0) -> active pro (₹4,999)
    const patchRes = await fetch(`${srv.baseUrl}/api/mrr/merchants/shop-gamma`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        plan: "pro",
        status: "active",
        reason: "Converted trial merchant to Pro",
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.merchant.mrr).toBe(4999);
    expect(patchBody.movement.newMrr).toBe(4999);
    expect(patchBody.summary.mrr).toBe(6998 + 4999);
    expect(patchBody.summary.activeSubscriptions).toBe(3);

    // 2. Verify GET /api/mrr/summary and GET /api/mrr/trends reflect the live update
    const summaryBody = await (
      await fetch(`${srv.baseUrl}/api/mrr/summary`, { headers })
    ).json();
    expect(summaryBody.mrr).toBe(11997);
    expect(summaryBody.arr).toBe(11997 * 12);
    expect(summaryBody.newMrr).toBe(4999);

    const trendsBody = await (
      await fetch(`${srv.baseUrl}/api/mrr/trends?months=6`, { headers })
    ).json();
    const latestPoint = trendsBody.points[trendsBody.points.length - 1];
    expect(latestPoint.period).toBe("2026-12");
    expect(latestPoint.mrr).toBe(11997);
    expect(latestPoint.newMrr).toBe(4999);

    // 3. Upgrade shop-beta from basic (₹1,999) -> enterprise (₹9,999) via paid annual invoice
    const invRes = await fetch(`${srv.baseUrl}/api/mrr/invoices`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        shopId: "shop-beta",
        plan: "enterprise",
        billingCycle: "annual",
        amountInr: 120000, // ₹10,000/mo equivalent
        status: "paid",
        note: "Annual enterprise contract",
      }),
    });
    expect(invRes.status).toBe(201);
    const invBody = await invRes.json();
    expect(invBody.invoice.monthlyEquivalentInr).toBe(10000);
    expect(invBody.merchant.plan).toBe("enterprise");
    expect(invBody.merchant.mrr).toBe(10000);
    // Previous total 11997 + (10000 - 1999) = 19998
    expect(invBody.summary.mrr).toBe(19998);
    expect(invBody.summary.expansionMrr).toBe(8001);

    // 4. Verify security audit logs recorded both financial mutations
    expect(auditEvents.some((e) => e.action === "mrr:merchant_update")).toBe(true);
    expect(auditEvents.some((e) => e.action === "billing:invoice_create")).toBe(true);
  });
});

// ============================================================================
// 4. UI Component Tests: AdminDashboard Synchronized MRR & RBAC Gating
// ============================================================================

describe("AdminDashboard UI — Synchronized MRR & RBAC Controls", () => {
  // Recharts ResponsiveContainer requires ResizeObserver in jsdom
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }

  it("renders live MRR KPIs and allows finance role to mutate merchant MRR state", async () => {
    const srv = await startTestServer({
      authDeps: buildAuthDeps(),
      mrrPersistence: createTestMrrPersistence(),
      nowMs: () => FIXED_NOW_MS,
    });

    const financeSession = makeSession("finance");
    render(
      React.createElement(AdminDashboard, {
        session: financeSession,
        mrrApiOptions: {
          baseUrl: srv.baseUrl,
          getToken: async () => "tok-finance",
        },
      }),
    );

    // Initial MRR = ₹6,998
    await waitFor(() => {
      expect(screen.getByText("₹6,998")).toBeInTheDocument();
    });
    expect(screen.getByText("Sharma Kirana Store")).toBeInTheDocument();
    expect(screen.getByText("Verma Electronics")).toBeInTheDocument();

    // Open Edit MRR modal for shop-gamma (trial -> active pro)
    fireEvent.click(screen.getByTestId("edit-mrr-shop-gamma"));
    const planSelect = screen.getByLabelText("Subscription Plan");
    const statusSelect = screen.getByLabelText("Subscription Status");
    fireEvent.change(statusSelect, { target: { value: "active" } });
    fireEvent.change(planSelect, { target: { value: "pro" } });

    fireEvent.click(screen.getByText("Save MRR State"));

    // Dashboard MRR KPI synchronizes immediately to ₹11,997
    await waitFor(() => {
      expect(screen.getByText("₹11,997")).toBeInTheDocument();
    });
  });

  it("renders read-only mode without edit controls for operations role", async () => {
    const srv = await startTestServer({
      authDeps: buildAuthDeps(),
      mrrPersistence: createTestMrrPersistence(),
      nowMs: () => FIXED_NOW_MS,
    });

    render(
      React.createElement(AdminDashboard, {
        session: makeSession("operations"),
        mrrApiOptions: {
          baseUrl: srv.baseUrl,
          getToken: async () => "tok-operations",
        },
      }),
    );

    await waitFor(() => {
      expect(screen.getByText("₹6,998")).toBeInTheDocument();
    });
    expect(screen.getByTestId("mrr-readonly-badge")).toBeInTheDocument();
    expect(screen.queryByTestId("edit-mrr-shop-gamma")).not.toBeInTheDocument();
  });

  it("blocks support and developer roles from accessing the MRR dashboard", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const role of ["support", "developer"] as const) {
      const { unmount } = render(
        React.createElement(AdminDashboard, {
          session: makeSession(role),
        }),
      );
      await waitFor(() => {
        expect(screen.getByText("Admin Access Unavailable")).toBeInTheDocument();
      });
      unmount();
    }
    warnSpy.mockRestore();
  });
});
