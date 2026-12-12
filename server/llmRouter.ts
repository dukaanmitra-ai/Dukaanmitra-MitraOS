/**
 * Provider-agnostic LLM Router for DukaanMitra OS.
 *
 * Primary: Groq OpenAI-compatible Chat Completions API (llama-3.3-70b-versatile)
 * Fallback: Verified Google Gemini model (default: gemini-2.5-flash)
 * Proxy fallback: Unified /api/v1/ai/copilot/generate when direct provider keys are unset
 *
 * Enforces strict per-attempt timeouts so primary + fallback always completes
 * within the total AI_TIMEOUT_MS budget (default: 15,000 ms).
 */

export type LlmProviderName = "groq" | "gemini" | "ai-service";

export interface LlmGenerateParams {
  prompt: string;
  systemInstruction?: string;
  shopId?: string;
  authorization?: string;
  channel?: string;
  temperature?: number;
  responseMimeType?: "text/plain" | "application/json";
  timeoutMs?: number;
}

export interface LlmGenerateResult {
  text: string;
  provider: LlmProviderName;
  model: string;
  latencyMs: number;
  fallbackTriggered: boolean;
  fallbackReason?: string;
}

export interface LlmRouterConfig {
  groqApiKey?: string;
  groqModel?: string;
  groqBaseUrl?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  geminiBaseUrl?: string;
  aiServiceUrl?: string;
  aiServiceToken?: string;
  totalTimeoutMs?: number;
  primaryTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class LlmRouterError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly provider?: LlmProviderName;
  readonly model?: string;
  readonly latencyMs?: number;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    meta?: { provider?: LlmProviderName; model?: string; latencyMs?: number },
  ) {
    super(message);
    this.name = "LlmRouterError";
    this.statusCode = statusCode;
    this.code = code;
    this.provider = meta?.provider;
    this.model = meta?.model;
    this.latencyMs = meta?.latencyMs;
  }
}

export const DEFAULT_GROQ_MODEL = "llama-3.3-70b-versatile";
export const DEFAULT_GEMINI_FALLBACK_MODEL = "gemini-2.5-flash";
export const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";
export const DEFAULT_GEMINI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_TOTAL_TIMEOUT_MS = 15_000;
export const DEFAULT_PRIMARY_TIMEOUT_MS = 8_000;

function readEnv(key: string): string {
  if (typeof process !== "undefined" && process.env && process.env[key]) {
    return String(process.env[key]).trim();
  }
  return "";
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  const code = (err as { code?: string }).code;
  return name === "AbortError" || code === "REQUEST_TIMEOUT";
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const effectiveTimeout = Math.max(50, timeoutMs);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new LlmRouterError(
          504,
          "REQUEST_TIMEOUT",
          "The AI response timed out. Please try again.",
        ),
      );
    }, effectiveTimeout);
  });

  try {
    return await Promise.race([
      fetchImpl(url, { ...init, signal: controller.signal }),
      timeoutPromise,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class LlmRouter {
  private readonly config: LlmRouterConfig;

  constructor(config: LlmRouterConfig = {}) {
    this.config = config;
  }

  private getFetch(): typeof fetch {
    return this.config.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private getGroqApiKey(): string {
    return (this.config.groqApiKey ?? readEnv("GROQ_API_KEY")).trim();
  }

  private getGroqModel(): string {
    return (
      this.config.groqModel ||
      readEnv("GROQ_MODEL") ||
      DEFAULT_GROQ_MODEL
    );
  }

  private getGroqBaseUrl(): string {
    return (
      this.config.groqBaseUrl ||
      readEnv("GROQ_BASE_URL") ||
      DEFAULT_GROQ_BASE_URL
    ).replace(/\/+$/, "");
  }

  private getGeminiApiKey(): string {
    return (this.config.geminiApiKey ?? readEnv("GEMINI_API_KEY")).trim();
  }

  private getGeminiModel(): string {
    return (
      this.config.geminiModel ||
      readEnv("GEMINI_FALLBACK_MODEL") ||
      readEnv("GEMINI_MODEL") ||
      DEFAULT_GEMINI_FALLBACK_MODEL
    );
  }

  private getGeminiBaseUrl(): string {
    return (
      this.config.geminiBaseUrl ||
      readEnv("GEMINI_BASE_URL") ||
      DEFAULT_GEMINI_BASE_URL
    ).replace(/\/+$/, "");
  }

  private getAiServiceUrl(): string {
    return (
      this.config.aiServiceUrl ||
      readEnv("AI_SERVICE_URL") ||
      "http://127.0.0.1:8000"
    ).replace(/\/+$/, "");
  }

  private getAiServiceToken(): string {
    return (this.config.aiServiceToken ?? readEnv("AI_SERVICE_TOKEN")).trim();
  }

  private async callGroq(
    params: LlmGenerateParams,
    timeoutMs: number,
  ): Promise<{ text: string; model: string }> {
    const apiKey = this.getGroqApiKey();
    const model = this.getGroqModel();
    const baseUrl = this.getGroqBaseUrl();

    const messages: Array<{ role: "system" | "user"; content: string }> = [];
    if (params.systemInstruction) {
      messages.push({ role: "system", content: params.systemInstruction });
    }
    messages.push({ role: "user", content: params.prompt });

    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: params.temperature ?? 0.2,
    };
    if (params.responseMimeType === "application/json") {
      body.response_format = { type: "json_object" };
    }

    const response = await fetchWithTimeout(
      this.getFetch(),
      `${baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
    );

    if (!response.ok) {
      const status = response.status === 429 || response.status >= 500 ? 503 : 502;
      throw new LlmRouterError(
        status,
        `GROQ_HTTP_${response.status}`,
        `Groq API returned HTTP ${response.status}.`,
        { provider: "groq", model },
      );
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = (data?.choices?.[0]?.message?.content ?? "").trim();
    if (!text) {
      throw new LlmRouterError(
        502,
        "GROQ_EMPTY_RESPONSE",
        "Groq API returned an empty response.",
        { provider: "groq", model },
      );
    }

    return { text, model };
  }

  private async callGemini(
    params: LlmGenerateParams,
    timeoutMs: number,
  ): Promise<{ text: string; model: string }> {
    const apiKey = this.getGeminiApiKey();
    const model = this.getGeminiModel();
    const baseUrl = this.getGeminiBaseUrl();

    const generationConfig: Record<string, unknown> = {
      temperature: params.temperature ?? 0.2,
    };
    if (params.responseMimeType === "application/json") {
      generationConfig.responseMimeType = "application/json";
    }

    const body: Record<string, unknown> = {
      contents: [
        {
          role: "user",
          parts: [{ text: params.prompt }],
        },
      ],
      generationConfig,
    };
    if (params.systemInstruction) {
      body.systemInstruction = {
        parts: [{ text: params.systemInstruction }],
      };
    }

    const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const response = await fetchWithTimeout(
      this.getFetch(),
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
    );

    if (!response.ok) {
      const status = response.status === 429 || response.status >= 500 ? 503 : 502;
      throw new LlmRouterError(
        status,
        `GEMINI_HTTP_${response.status}`,
        `Gemini API returned HTTP ${response.status}.`,
        { provider: "gemini", model },
      );
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .map((p) => p?.text ?? "")
      .join("")
      .trim();

    if (!text) {
      throw new LlmRouterError(
        502,
        "GEMINI_EMPTY_RESPONSE",
        "Gemini API returned an empty response.",
        { provider: "gemini", model },
      );
    }

    return { text, model };
  }

  private async callUnifiedAiService(
    params: LlmGenerateParams,
    timeoutMs: number,
  ): Promise<{ text: string; model: string; provider: LlmProviderName }> {
    const aiServiceUrl = this.getAiServiceUrl();
    const token = this.getAiServiceToken();
    const authHeader =
      params.authorization || (token ? `Bearer ${token}` : undefined);

    const response = await fetchWithTimeout(
      this.getFetch(),
      `${aiServiceUrl}/api/v1/ai/copilot/generate`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authHeader ? { Authorization: authHeader } : {}),
        },
        body: JSON.stringify({
          prompt: params.prompt,
          systemInstruction: params.systemInstruction ?? "",
          shopId: params.shopId,
          channel: params.channel || "mitra-os-desktop",
        }),
      },
      timeoutMs,
    );

    if (response.status === 401 || response.status === 403) {
      throw new LlmRouterError(
        response.status,
        "AI_AUTHORIZATION_FAILED",
        "Not authorized to invoke AI service for this shop.",
        { provider: "ai-service" },
      );
    }

    if (!response.ok) {
      throw new LlmRouterError(
        502,
        "AI_UPSTREAM_ERROR",
        "AI service returned an error.",
        { provider: "ai-service" },
      );
    }

    const data = (await response.json()) as {
      text?: string;
      message?: string;
      provider?: string;
      model?: string;
    };
    const text = (data.text || data.message || "").trim();
    if (!text) {
      throw new LlmRouterError(
        502,
        "AI_EMPTY_RESPONSE",
        "No response returned from AI service.",
        { provider: "ai-service" },
      );
    }

    const provider: LlmProviderName =
      data.provider === "groq" || data.provider === "gemini"
        ? data.provider
        : "ai-service";
    const model =
      data.model ||
      (provider === "groq" ? this.getGroqModel() : "unified-copilot");

    return { text, model, provider };
  }

  async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    const startedAt = Date.now();
    const totalTimeoutMs =
      params.timeoutMs ?? this.config.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
    const hasGroq = Boolean(this.getGroqApiKey());
    const hasGemini = Boolean(this.getGeminiApiKey());

    // 1. Primary: Groq (llama-3.3-70b-versatile)
    if (hasGroq) {
      const primaryBudget = hasGemini
        ? Math.min(
            this.config.primaryTimeoutMs ?? DEFAULT_PRIMARY_TIMEOUT_MS,
            Math.max(500, Math.floor(totalTimeoutMs * 0.55)),
          )
        : totalTimeoutMs;

      try {
        const res = await this.callGroq(params, primaryBudget);
        return {
          text: res.text,
          provider: "groq",
          model: res.model,
          latencyMs: Date.now() - startedAt,
          fallbackTriggered: false,
        };
      } catch (groqError) {
        const reason =
          groqError instanceof LlmRouterError
            ? groqError.code
            : isAbortOrTimeoutError(groqError)
              ? "GROQ_TIMEOUT"
              : "GROQ_ERROR";

        if (!hasGemini) {
          if (groqError instanceof LlmRouterError) {
            throw groqError;
          }
          throw new LlmRouterError(
            isAbortOrTimeoutError(groqError) ? 504 : 502,
            reason,
            "AI provider failed and no fallback provider is configured.",
            {
              provider: "groq",
              model: this.getGroqModel(),
              latencyMs: Date.now() - startedAt,
            },
          );
        }

        // 2. Fallback: Verified Gemini model within remaining timeout budget
        const elapsed = Date.now() - startedAt;
        const remainingBudget = totalTimeoutMs - elapsed;
        if (remainingBudget <= 100) {
          throw new LlmRouterError(
            504,
            "REQUEST_TIMEOUT",
            "The AI response timed out before fallback could execute.",
            {
              provider: "groq",
              model: this.getGroqModel(),
              latencyMs: elapsed,
            },
          );
        }

        try {
          const fallbackRes = await this.callGemini(params, remainingBudget);
          return {
            text: fallbackRes.text,
            provider: "gemini",
            model: fallbackRes.model,
            latencyMs: Date.now() - startedAt,
            fallbackTriggered: true,
            fallbackReason: reason,
          };
        } catch (geminiError) {
          if (geminiError instanceof LlmRouterError) {
            throw geminiError;
          }
          throw new LlmRouterError(
            isAbortOrTimeoutError(geminiError) ? 504 : 502,
            "AI_FALLBACK_FAILED",
            "Both primary and fallback AI providers failed.",
            {
              provider: "gemini",
              model: this.getGeminiModel(),
              latencyMs: Date.now() - startedAt,
            },
          );
        }
      }
    }

    // 2. Gemini-only when Groq key is unset but Gemini key is configured
    if (hasGemini) {
      const res = await this.callGemini(params, totalTimeoutMs);
      return {
        text: res.text,
        provider: "gemini",
        model: res.model,
        latencyMs: Date.now() - startedAt,
        fallbackTriggered: true,
        fallbackReason: "GROQ_NOT_CONFIGURED",
      };
    }

    // 3. Unified AI service proxy fallback when neither direct API key is configured
    const proxyRes = await this.callUnifiedAiService(params, totalTimeoutMs);
    return {
      text: proxyRes.text,
      provider: proxyRes.provider,
      model: proxyRes.model,
      latencyMs: Date.now() - startedAt,
      fallbackTriggered: false,
    };
  }
}

export const defaultLlmRouter = new LlmRouter();
