import http from "http";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApiApp } from "../../server/apiRouter";
import {
  DEFAULT_GEMINI_FALLBACK_MODEL,
  DEFAULT_GROQ_MODEL,
  LlmRouter,
} from "../../server/llmRouter";
import type { ServerAuthContext } from "../../server/security/authContext";
import type { AuditRecordInput } from "../../server/security/guards";
import {
  fastChat,
  FeatureUnavailableError,
  generateMarketingContent,
  generateMarketingPoster,
  getTemporalForecast,
  parseImageBill,
  routeMessage,
  searchGroundingQuery,
  setLlmRouter,
} from "../../services/geminiService";
import { defaultLlmRouter } from "../../server/llmRouter";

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

function createOwnerAuthDeps() {
  return {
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
  };
}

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
  setLlmRouter(defaultLlmRouter);
});

describe("LlmRouter & Express AI Routes", () => {
  it("serves all four AI routes via Groq llama-3.3-70b-versatile and records structured audit logs", async () => {
    const providerCalls: Array<{ url: string; model: string }> = [];
    const auditLogs: Array<AuditRecordInput & { timestamp: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
      };
      providerCalls.push({ url, model: parsedBody.model ?? "" });

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "Namaste! Aapka Hinglish message tayyar hai.",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const router = new LlmRouter({
      groqApiKey: "gsk_test_key",
      geminiApiKey: "gemini_test_key",
      fetchImpl: mockFetch,
    });

    const app = createTestApiApp({
      authDeps: createOwnerAuthDeps(),
      llmRouter: router,
      auditSink: (record) => {
        auditLogs.push(record);
      },
    });

    await withServer(app, async (baseUrl) => {
      // 1. /api/munim-chat
      const r1 = await fetch(`${baseUrl}/api/munim-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "DukaanMitra kya hai?" }),
      });
      expect(r1.status).toBe(200);
      expect(((await r1.json()) as { reply: string }).reply).toContain("Namaste");

      // 2. /api/ai/merchant-chat
      const r2 = await fetch(`${baseUrl}/api/ai/merchant-chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({
          shopId: "shop_alpha",
          message: "Ramesh ka udhaar reminder banao",
        }),
      });
      expect(r2.status).toBe(200);
      expect(((await r2.json()) as { reply: string }).reply).toContain("Namaste");

      // 3. /api/ai/marketing-copy
      const r3 = await fetch(`${baseUrl}/api/ai/marketing-copy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({
          shopId: "shop_alpha",
          campaignType: "Diwali Offer",
          details: "Fresh sweets and dry fruits available",
        }),
      });
      expect(r3.status).toBe(200);
      expect(((await r3.json()) as { content: string }).content).toContain("Namaste");

      // 4. /api/ai/alert-nudge
      const r4 = await fetch(`${baseUrl}/api/ai/alert-nudge`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({
          shopId: "shop_alpha",
          title: "Udhaar Pending",
          description: "Ramesh ji ka Rs 500 7 din se pending hai",
        }),
      });
      expect(r4.status).toBe(200);
      expect(((await r4.json()) as { nudge: string }).nudge).toContain("Namaste");
    });

    expect(providerCalls).toHaveLength(4);
    for (const call of providerCalls) {
      expect(call.url).toContain("api.groq.com/openai/v1/chat/completions");
      expect(call.model).toBe(DEFAULT_GROQ_MODEL);
    }

    expect(auditLogs).toHaveLength(4);
    for (const log of auditLogs) {
      expect(log.metadata?.provider).toBe("groq");
      expect(log.metadata?.model).toBe(DEFAULT_GROQ_MODEL);
      expect(log.metadata?.fallbackTriggered).toBe(false);
      expect(typeof log.metadata?.latencyMs).toBe("number");
    }
  });

  it("automatically falls back to verified Gemini model on Groq 429 and 503 errors", async () => {
    const auditLogs: Array<AuditRecordInput & { timestamp: string }> = [];
    let groqStatusToReturn = 429;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.groq.com")) {
        return new Response(JSON.stringify({ error: "rate limited" }), {
          status: groqStatusToReturn,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        expect(url).toContain(DEFAULT_GEMINI_FALLBACK_MODEL);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: "Gemini fallback response ready." }],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const router = new LlmRouter({
      groqApiKey: "gsk_test_key",
      geminiApiKey: "gemini_test_key",
      fetchImpl: mockFetch,
    });

    const app = createTestApiApp({
      authDeps: createOwnerAuthDeps(),
      llmRouter: router,
      auditSink: (record) => {
        auditLogs.push(record);
      },
    });

    await withServer(app, async (baseUrl) => {
      // Simulate Groq 429
      groqStatusToReturn = 429;
      const r429 = await fetch(`${baseUrl}/api/ai/merchant-chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({
          shopId: "shop_alpha",
          message: "Aaj ka hisab batao",
        }),
      });
      expect(r429.status).toBe(200);
      expect(((await r429.json()) as { reply: string }).reply).toBe(
        "Gemini fallback response ready.",
      );

      // Simulate Groq 503
      groqStatusToReturn = 503;
      const r503 = await fetch(`${baseUrl}/api/ai/marketing-copy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({
          shopId: "shop_alpha",
          campaignType: "Holi Sale",
          details: "Gujiya and colours in stock",
        }),
      });
      expect(r503.status).toBe(200);
      expect(((await r503.json()) as { content: string }).content).toBe(
        "Gemini fallback response ready.",
      );
    });

    expect(auditLogs).toHaveLength(2);
    expect(auditLogs[0].metadata).toMatchObject({
      provider: "gemini",
      model: DEFAULT_GEMINI_FALLBACK_MODEL,
      fallbackTriggered: true,
      fallbackReason: "GROQ_HTTP_429",
    });
    expect(auditLogs[1].metadata).toMatchObject({
      provider: "gemini",
      model: DEFAULT_GEMINI_FALLBACK_MODEL,
      fallbackTriggered: true,
      fallbackReason: "GROQ_HTTP_503",
    });
  });

  it("enforces per-attempt timeout budget so primary timeout + fallback finishes well within totalTimeoutMs", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("api.groq.com")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: "Fast Gemini recovery." }] } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const router = new LlmRouter({
      groqApiKey: "gsk_test_key",
      geminiApiKey: "gemini_test_key",
      totalTimeoutMs: 1_500,
      primaryTimeoutMs: 150,
      fetchImpl: mockFetch,
    });

    const result = await router.generate({ prompt: "Hello" });
    expect(result.provider).toBe("gemini");
    expect(result.fallbackTriggered).toBe(true);
    expect(result.text).toBe("Fast Gemini recovery.");
    expect(result.latencyMs).toBeLessThan(1_500);
  });
});

describe("services/geminiService.ts shared router & explicit unavailable errors", () => {
  it("routes text and JSON helpers through LlmRouter", async () => {
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        response_format?: { type?: string };
      };
      const content =
        body.response_format?.type === "json_object"
          ? JSON.stringify({
              intent: "CREDIT",
              confidence: 0.95,
              reasoning: "Udhaar mention",
              suggestedAgent: "udhaar_agent",
            })
          : "Diwali dhamaka offer!";

      return new Response(
        JSON.stringify({ choices: [{ message: { content } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    setLlmRouter(
      new LlmRouter({
        groqApiKey: "gsk_test_key",
        fetchImpl: mockFetch,
      }),
    );

    const routed = await routeMessage("Ramesh 500 udhaar", "shop_alpha");
    expect(routed.intent).toBe("CREDIT");

    const copy = await generateMarketingContent("Festival", "Sweets 10% off");
    expect(copy).toBe("Diwali dhamaka offer!");

    const reply = await fastChat("Namaste");
    expect(reply).toBe("Diwali dhamaka offer!");
  });

  it("throws FeatureUnavailableError for unbacked stubs", async () => {
    await expect(getTemporalForecast([])).rejects.toThrow(FeatureUnavailableError);
    await expect(parseImageBill("base64data")).rejects.toThrow(
      FeatureUnavailableError,
    );
    await expect(generateMarketingPoster("Diwali")).rejects.toThrow(
      FeatureUnavailableError,
    );
    await expect(searchGroundingQuery("sugar price")).rejects.toThrow(
      FeatureUnavailableError,
    );
  });
});
