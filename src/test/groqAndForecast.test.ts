import http from "http";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApiApp } from "../../server/apiRouter";
import {
  DEFAULT_GROQ_FALLBACK_MODEL,
  DEFAULT_GROQ_MODEL,
  generateWithGroqAdapter,
  resolveGroqConfig,
} from "../../server/ai/groqAdapter";
import type { ServerAuthContext } from "../../server/security/authContext";
import { getTemporalForecast } from "../../services/geminiService";
import type { Transaction } from "../../types";

const ownerCtx: ServerAuthContext = {
  uid: "owner_forecast_1",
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

function makeTx(overrides: Partial<Transaction>): Transaction {
  return {
    transId: `tx_${Math.random().toString(36).slice(2, 8)}`,
    storeId: "shop_alpha",
    phone: "9999999999",
    amount: 500,
    items: "Atta 5kg",
    date: "2026-01-01",
    customerName: "Ramesh",
    type: "sale",
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AI_PROVIDER;
  delete process.env.GROQ_API_KEY;
  delete process.env.GROQ_MODEL;
  delete process.env.NODE_ENV;
});

describe("Groq Llama-3.3-70b Provider Adapter & Production Guardrails", () => {
  it("calls Groq llama-3.3-70b-versatile when configured", async () => {
    const calledModels: string[] = [];
    const mockFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      calledModels.push(body.model);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Ramesh ka 500 udhaar note ho gaya." } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const result = await generateWithGroqAdapter({
      prompt: "Ramesh 500 udhaar",
      systemInstruction: "You are Munim AI.",
      env: { GROQ_API_KEY: "test_groq_key_123" },
      fetchImpl: mockFetch,
    });

    expect(result.provider).toBe("groq");
    expect(result.model).toBe(DEFAULT_GROQ_MODEL);
    expect(result.usedFallback).toBe(false);
    expect(result.text).toContain("Ramesh");
    expect(calledModels).toEqual(["llama-3.3-70b-versatile"]);
  });

  it("falls back to validated llama-3.1-8b-instant on transient 503", async () => {
    const calledModels: string[] = [];
    const mockFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      calledModels.push(body.model);
      if (calledModels.length === 1) {
        return new Response("rate limited", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Fallback response from Llama 3.1." } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const result = await generateWithGroqAdapter({
      prompt: "Aaj ki bikri batao",
      systemInstruction: "You are Munim AI.",
      env: { GROQ_API_KEY: "test_groq_key_123" },
      fetchImpl: mockFetch,
    });

    expect(result.usedFallback).toBe(true);
    expect(result.model).toBe(DEFAULT_GROQ_FALLBACK_MODEL);
    expect(calledModels).toEqual([
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
    ]);
  });

  it("rejects nonexistent models like gemini-4-hydrogen and forbids mock in production", () => {
    expect(() =>
      resolveGroqConfig({
        GROQ_API_KEY: "test_key",
        GROQ_MODEL: "gemini-4-hydrogen",
      }),
    ).toThrow(/not in the validated Groq model allowlist/i);

    expect(() =>
      resolveGroqConfig({
        NODE_ENV: "production",
        AI_PROVIDER: "mock",
      }),
    ).toThrow(/Mock AI provider is forbidden in production/i);
  });

  it("routes /api/ai/merchant-chat directly to Groq when AI_PROVIDER=groq", async () => {
    process.env.AI_PROVIDER = "groq";
    process.env.GROQ_API_KEY = "test_groq_key_live";
    const realFetch = globalThis.fetch;
    const groqCalls: Array<{ url: string; model: string }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.groq.com/openai/v1/chat/completions")) {
        const body = JSON.parse(String(init?.body));
        groqCalls.push({ url, model: body.model });
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "Groq Llama-3.3-70b reply ready." } }],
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
          Authorization: "Bearer valid_tok",
        },
        body: JSON.stringify({
          shopId: "shop_alpha",
          message: "Aaj ka MRR summary do",
        }),
      });
      const data = (await res.json()) as { reply?: string };
      expect(res.status).toBe(200);
      expect(data.reply).toContain("Groq Llama-3.3-70b");
    });

    expect(groqCalls).toHaveLength(1);
    expect(groqCalls[0].model).toBe("llama-3.3-70b-versatile");
  });
});

describe("Transaction-Backed MRR & Temporal Forecasting", () => {
  it("handles empty datasets cleanly without returning static stub values", async () => {
    const res = await getTemporalForecast([]);
    expect(res.predicted_revenue).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(res.projected_mrr).toBe(0);
    expect(res.data_points).toBe(0);
  });

  it("computes growing revenue projections from upward-trending transactions", async () => {
    const growing: Transaction[] = [
      makeTx({ date: "2026-01-01", amount: 1000, type: "sale" }),
      makeTx({ date: "2026-01-02", amount: 1200, type: "sale" }),
      makeTx({ date: "2026-01-03", amount: 1400, type: "sale" }),
      makeTx({ date: "2026-01-04", amount: 1600, type: "sale" }),
      makeTx({ date: "2026-01-05", amount: 1800, type: "payment" }),
    ];
    const res = await getTemporalForecast(growing);
    expect(res.predicted_revenue).toHaveLength(7);
    expect(res.predicted_revenue).not.toEqual([100, 200, 150, 300, 250, 400, 350]);
    expect(res.predicted_revenue[0]).toBeGreaterThanOrEqual(1900);
    expect(res.predicted_revenue[6]).toBeGreaterThan(res.predicted_revenue[0]);
    expect(res.projected_mrr).toBeGreaterThan(55_000);
    expect(res.growth_rate_pct).toBeGreaterThan(0);
    expect(res.growth_strategy).toContain("High-Growth Scaling");
  });

  it("detects declining revenue and high udhaar credit exposure", async () => {
    const declining: Transaction[] = [
      makeTx({ date: "2026-01-01", amount: 2000, type: "sale" }),
      makeTx({ date: "2026-01-02", amount: 1700, type: "sale" }),
      makeTx({ date: "2026-01-03", amount: 1400, type: "sale" }),
      makeTx({ date: "2026-01-04", amount: 1100, type: "sale" }),
    ];
    const resDeclining = await getTemporalForecast(declining);
    expect(resDeclining.growth_rate_pct).toBeLessThan(0);
    expect(resDeclining.growth_strategy).toContain("Retention");

    const udhaarHeavy: Transaction[] = [
      makeTx({ date: "2026-01-01", amount: 1000, type: "sale" }),
      makeTx({ date: "2026-01-02", amount: 1000, type: "sale" }),
      makeTx({ date: "2026-01-02", amount: 1500, type: "udhaar" }),
    ];
    const resUdhaar = await getTemporalForecast(udhaarHeavy);
    expect(resUdhaar.udhaar_exposure).toBe(1500);
    expect(resUdhaar.growth_strategy).toContain("Credit Recovery");
  });

  it("serves authenticated tenant-scoped POST /api/ai/forecast and blocks cross-shop access", async () => {
    const auditRecords: unknown[] = [];
    const app = createTestApiApp({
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
        auditRecords.push(entry);
      },
    });

    await withServer(app, async (baseUrl) => {
      const txns = [
        makeTx({ date: "2026-02-01", amount: 2500, type: "sale" }),
        makeTx({ date: "2026-02-02", amount: 2700, type: "sale" }),
        makeTx({ date: "2026-02-03", amount: 2900, type: "sale" }),
      ];

      // Authenticated call via getTemporalForecast remote option
      const forecast = await getTemporalForecast(txns, {
        shopId: "shop_alpha",
        apiBaseUrl: baseUrl,
        authToken: "valid_tok",
      });
      expect(forecast.projected_mrr).toBeGreaterThan(80_000);
      expect(auditRecords).toHaveLength(1);

      // Cross-tenant call must return 403
      const crossRes = await fetch(`${baseUrl}/api/ai/forecast`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid_tok",
        },
        body: JSON.stringify({
          shopId: "shop_other",
          transactions: txns,
        }),
      });
      expect(crossRes.status).toBe(403);

      // Unauthenticated call must return 401
      const unauthRes = await fetch(`${baseUrl}/api/ai/forecast`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shopId: "shop_alpha",
          transactions: txns,
        }),
      });
      expect(unauthRes.status).toBe(401);
    });
  });
});
