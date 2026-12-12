import http from "http";
import type { AddressInfo } from "net";
import { describe, expect, it, vi, afterEach } from "vitest";
import { createTestApiApp } from "../../server/apiRouter";
import type { ServerAuthContext } from "../../server/security/authContext";

const ownerCtx: ServerAuthContext = {
  uid: "owner_1",
  email: "owner@shop.in",
  role: "client",
  tenantId: "shop_alpha",
  shopId: "shop_alpha",
  status: "active",
  tierVersion: 1,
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

describe("Unified Groq Copilot Routing (/api/v1/ai/*)", () => {
  it("routes /api/ai/merchant-chat to unified /api/v1/ai/copilot/generate with shopId and auth header", async () => {
    const realFetch = globalThis.fetch;
    const upstreamCalls: Array<{ url: string; init?: RequestInit }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/api/v1/ai/copilot/generate")) {
        upstreamCalls.push({ url, init });
        return new Response(
          JSON.stringify({
            text: "Ramesh ka 500 udhaari proposal tayyar hai.",
            provider: "groq",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    });

    const app = createTestApiApp({
      authDeps: {
        verifyIdToken: async () => ({
          uid: ownerCtx.uid,
          email: ownerCtx.email,
          role: ownerCtx.role,
          tenantId: ownerCtx.tenantId,
          status: ownerCtx.status,
          tierVersion: ownerCtx.tierVersion,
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
      const res = await realFetch(`${baseUrl}/api/ai/merchant-chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid_owner_tok",
        },
        body: JSON.stringify({
          shopId: "shop_alpha",
          message: "Ramesh ka 500 udhaari likho",
        }),
      });
      const data = (await res.json()) as { reply?: string };
      expect(res.status).toBe(200);
      expect(data.reply).toContain("Ramesh");
    });

    expect(upstreamCalls).toHaveLength(1);
    const headers = upstreamCalls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer valid_owner_tok");
    const body = JSON.parse(String(upstreamCalls[0].init?.body));
    expect(body.shopId).toBe("shop_alpha");
    expect(body.channel).toBe("mitra-os-desktop");
  });

  it("blocks cross-shop merchant-chat requests with 403 before calling /api/v1/ai/*", async () => {
    const realFetch = globalThis.fetch;
    const upstreamCalls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/api/v1/ai/")) {
        upstreamCalls.push(url);
      }
      return realFetch(input, init);
    });

    const app = createTestApiApp({
      authDeps: {
        verifyIdToken: async () => ({
          uid: ownerCtx.uid,
          email: ownerCtx.email,
          role: ownerCtx.role,
          tenantId: ownerCtx.tenantId,
          status: ownerCtx.status,
          tierVersion: ownerCtx.tierVersion,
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
      const res = await realFetch(`${baseUrl}/api/ai/merchant-chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid_owner_tok",
        },
        body: JSON.stringify({
          shopId: "shop_other_tenant",
          message: "Show sales",
        }),
      });
      expect(res.status).toBe(403);
    });

    expect(upstreamCalls).toHaveLength(0);
  });
});
