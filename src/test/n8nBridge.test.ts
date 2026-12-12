import http from "http";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApiApp } from "../../server/apiRouter";
import type { ServerAuthContext } from "../../server/security/authContext";
import {
  MAX_UNAPPROVED_SPENDING,
  signN8nWebhookPayload,
} from "../../server/security/n8nBridge";

const TEST_WEBHOOK_SECRET = "test_n8n_hmac_secret_2026";

const ownerCtx: ServerAuthContext = {
  uid: "owner_n8n_1",
  email: "owner@shop.in",
  role: "client",
  shopId: "shop_alpha",
  status: "active",
  authTimeMs: Date.now() - 10_000,
  sessionRevokedAtMs: null,
};

async function withServer<T>(
  app: ReturnType<typeof createTestApiApp>,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HMAC-Signed n8n Automation Bridge & 5-Tier RBAC", () => {
  it("keeps MAX_UNAPPROVED_SPENDING strictly equal to 0", () => {
    expect(MAX_UNAPPROVED_SPENDING).toBe(0);
  });

  it("dispatches HMAC-signed shop events to n8n and logs audit record", async () => {
    const realFetch = globalThis.fetch;
    const outboundHeaders: Record<string, string>[] = [];
    const auditLogs: unknown[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("http://n8n.local/webhook/low_stock_alert")) {
        outboundHeaders.push((init?.headers ?? {}) as Record<string, string>);
        return new Response(
          JSON.stringify({ status: "processed", workflow: "low-stock-alert" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    });

    const app = createTestApiApp({
      n8nWebhookSecret: TEST_WEBHOOK_SECRET,
      n8nWebhookBaseUrl: "http://n8n.local/webhook",
      authDeps: {
        verifyIdToken: async () => ({
          uid: ownerCtx.uid,
          email: ownerCtx.email,
          auth_time: Math.floor(ownerCtx.authTimeMs / 1000),
        }),
        loadUserProfile: async () => ({
          role: ownerCtx.role,
          shopId: ownerCtx.shopId,
          status: ownerCtx.status,
        }),
      },
      auditSink: async (entry) => {
        auditLogs.push(entry);
      },
    });

    await withServer(app, async (baseUrl) => {
      const res = await realFetch(`${baseUrl}/api/webhooks/n8n/dispatch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid_owner",
          "Idempotency-Key": "evt_low_stock_01",
        },
        body: JSON.stringify({
          shopId: "shop_alpha",
          eventType: "low_stock_alert",
          payload: { sku: "ATTA-5KG", remainingQty: 2 },
        }),
      });
      const data = (await res.json()) as { status?: string };
      expect(res.status).toBe(200);
      expect(data.status).toBe("dispatched");
    });

    expect(outboundHeaders).toHaveLength(1);
    expect(outboundHeaders[0]["X-DukaanMitra-Signature"]).toMatch(
      /^sha256=[a-f0-9]{64}$/,
    );
    expect(outboundHeaders[0]["X-DukaanMitra-Timestamp"]).toMatch(/^\d+$/);
    expect(outboundHeaders[0]["X-Tenant-Id"]).toBe("shop_alpha");
    expect(auditLogs).toHaveLength(1);
  });

  it("blocks unapproved spending > 0 in n8n dispatch with HTTP 403", async () => {
    const app = createTestApiApp({
      n8nWebhookSecret: TEST_WEBHOOK_SECRET,
      n8nWebhookBaseUrl: "http://n8n.local/webhook",
      authDeps: {
        verifyIdToken: async () => ({
          uid: ownerCtx.uid,
          email: ownerCtx.email,
          auth_time: Math.floor(ownerCtx.authTimeMs / 1000),
        }),
        loadUserProfile: async () => ({
          role: ownerCtx.role,
          shopId: ownerCtx.shopId,
          status: ownerCtx.status,
        }),
      },
    });

    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/webhooks/n8n/dispatch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid_owner",
        },
        body: JSON.stringify({
          shopId: "shop_alpha",
          eventType: "payment_reminder",
          payload: { spendAmount: 250 },
        }),
      });
      expect(res.status).toBe(403);
    });
  });

  it("verifies HMAC signature and 5-tier RBAC on /api/webhooks/n8n/callback (200 / 401 / 403)", async () => {
    const auditLogs: unknown[] = [];
    const app = createTestApiApp({
      n8nWebhookSecret: TEST_WEBHOOK_SECRET,
      auditSink: async (entry) => {
        auditLogs.push(entry);
      },
    });

    await withServer(app, async (baseUrl) => {
      // 1. Valid signed callback with authorized role -> 200
      const validBody = JSON.stringify({
        eventType: "ca_summary",
        shopId: "shop_alpha",
        actorId: "ca_worker_1",
        actorRole: "finance",
        workflowId: "dukaanmitra-ca-summary-v1",
        payload: { period: "2026-Q1" },
      });
      const validHeaders = signN8nWebhookPayload(validBody, TEST_WEBHOOK_SECRET);
      const okRes = await fetch(`${baseUrl}/api/webhooks/n8n/callback`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DukaanMitra-Signature": validHeaders.signature,
          "X-DukaanMitra-Timestamp": validHeaders.timestamp,
        },
        body: validBody,
      });
      expect(okRes.status).toBe(200);
      expect(auditLogs).toHaveLength(1);

      // 2. Unsigned request -> 401
      const unsignedRes = await fetch(`${baseUrl}/api/webhooks/n8n/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: validBody,
      });
      expect(unsignedRes.status).toBe(401);

      // 3. Tampered signature -> 401
      const tamperedRes = await fetch(`${baseUrl}/api/webhooks/n8n/callback`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DukaanMitra-Signature": "sha256=" + "0".repeat(64),
          "X-DukaanMitra-Timestamp": validHeaders.timestamp,
        },
        body: validBody,
      });
      expect(tamperedRes.status).toBe(401);

      // 4. Signed request with unauthorized 5-tier RBAC role (support -> ca_summary) -> 403
      const unauthorizedRoleBody = JSON.stringify({
        eventType: "ca_summary",
        shopId: "shop_alpha",
        actorId: "support_1",
        actorRole: "support",
        payload: {},
      });
      const unauthHeaders = signN8nWebhookPayload(
        unauthorizedRoleBody,
        TEST_WEBHOOK_SECRET,
      );
      const forbiddenRes = await fetch(`${baseUrl}/api/webhooks/n8n/callback`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DukaanMitra-Signature": unauthHeaders.signature,
          "X-DukaanMitra-Timestamp": unauthHeaders.timestamp,
        },
        body: unauthorizedRoleBody,
      });
      expect(forbiddenRes.status).toBe(403);
    });
  });
});
