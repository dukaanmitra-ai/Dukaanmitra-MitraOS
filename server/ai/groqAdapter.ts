import { ServerSecurityError } from "../security/firebaseAdmin";
import { withTimeout } from "../security/guards";

export const DEFAULT_GROQ_MODEL = "llama-3.3-70b-versatile";
export const DEFAULT_GROQ_FALLBACK_MODEL = "llama-3.1-8b-instant";
export const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";

export const VALIDATED_GROQ_MODELS: ReadonlySet<string> = new Set([
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
  "mixtral-8x7b-32768",
  "gemma2-9b-it",
]);

export interface GroqAdapterConfig {
  provider: "groq" | "ai-service" | "mock";
  apiKey: string;
  primaryModel: string;
  fallbackModel: string | null;
  baseUrl: string;
  isProduction: boolean;
}

export interface GroqGenerateParams {
  prompt: string;
  systemInstruction: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export interface GroqGenerateResult {
  text: string;
  model: string;
  provider: "groq";
  usedFallback: boolean;
}

export function isProductionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = (env.NODE_ENV || "").trim().toLowerCase();
  const execMode = (env.EXECUTION_MODE || "").trim().toLowerCase();
  return nodeEnv === "production" || execMode === "production";
}

export function resolveGroqConfig(
  env: NodeJS.ProcessEnv = process.env,
): GroqAdapterConfig {
  const production = isProductionEnv(env);
  const rawProvider = (env.AI_PROVIDER || env.MODEL_PROVIDER || "")
    .trim()
    .toLowerCase();

  let provider: "groq" | "ai-service" | "mock";
  if (!rawProvider) {
    provider = env.GROQ_API_KEY?.trim() ? "groq" : "ai-service";
  } else if (
    rawProvider === "groq" ||
    rawProvider === "ai-service" ||
    rawProvider === "mock"
  ) {
    provider = rawProvider;
  } else {
    throw new ServerSecurityError(
      503,
      "INVALID_AI_PROVIDER",
      `Unsupported AI_PROVIDER '${rawProvider}'. Configure 'groq' or 'ai-service'.`,
    );
  }

  if (production && provider === "mock") {
    throw new ServerSecurityError(
      503,
      "MOCK_PROVIDER_FORBIDDEN_IN_PRODUCTION",
      "Mock AI provider is forbidden in production. Configure Groq Llama-3.3-70b.",
    );
  }

  const primaryModel = (env.GROQ_MODEL || DEFAULT_GROQ_MODEL).trim();
  if (!VALIDATED_GROQ_MODELS.has(primaryModel)) {
    throw new ServerSecurityError(
      503,
      "INVALID_GROQ_MODEL",
      `Model '${primaryModel}' is not in the validated Groq model allowlist.`,
    );
  }

  const rawFallback = (
    env.GROQ_FALLBACK_MODEL ?? DEFAULT_GROQ_FALLBACK_MODEL
  ).trim();
  let fallbackModel: string | null = null;
  if (rawFallback && rawFallback.toLowerCase() !== "none") {
    if (!VALIDATED_GROQ_MODELS.has(rawFallback)) {
      throw new ServerSecurityError(
        503,
        "INVALID_GROQ_FALLBACK_MODEL",
        `Fallback model '${rawFallback}' is not in the validated Groq model allowlist.`,
      );
    }
    fallbackModel = rawFallback !== primaryModel ? rawFallback : null;
  }

  // Strictly read server-side GROQ_API_KEY; never read VITE_* or NEXT_PUBLIC_*.
  const apiKey = (env.GROQ_API_KEY || "").trim();
  const baseUrl = (env.GROQ_BASE_URL || DEFAULT_GROQ_BASE_URL)
    .trim()
    .replace(/\/+$/, "");

  return {
    provider,
    apiKey,
    primaryModel,
    fallbackModel,
    baseUrl,
    isProduction: production,
  };
}

async function invokeGroqChatCompletion(params: {
  prompt: string;
  systemInstruction: string;
  model: string;
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const response = await withTimeout(
      params.fetchImpl(`${params.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify({
          model: params.model,
          temperature: 0.2,
          messages: [
            ...(params.systemInstruction
              ? [{ role: "system", content: params.systemInstruction }]
              : []),
            { role: "user", content: params.prompt },
          ],
        }),
        signal: controller.signal,
      }),
      params.timeoutMs,
      "Groq AI response",
    );

    if (response.status === 401 || response.status === 403) {
      throw new ServerSecurityError(
        502,
        "GROQ_AUTH_FAILED",
        "Groq API authentication failed.",
      );
    }

    if (!response.ok) {
      const status =
        response.status === 429 || response.status >= 500 ? 503 : 502;
      throw new ServerSecurityError(
        status,
        "GROQ_UPSTREAM_ERROR",
        `Groq API returned HTTP ${response.status}.`,
      );
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = (data.choices?.[0]?.message?.content || "").trim();
    if (!text) {
      throw new ServerSecurityError(
        502,
        "GROQ_EMPTY_RESPONSE",
        "Groq API returned an empty completion.",
      );
    }
    return text;
  } finally {
    clearTimeout(timeoutHandle);
  }
}

export async function generateWithGroqAdapter(
  params: GroqGenerateParams,
): Promise<GroqGenerateResult> {
  const cfg = resolveGroqConfig(params.env);
  if (!cfg.apiKey) {
    throw new ServerSecurityError(
      503,
      "GROQ_API_KEY_MISSING",
      "GROQ_API_KEY is not configured on the server.",
    );
  }

  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const timeoutMs = params.timeoutMs ?? 15_000;

  try {
    const text = await invokeGroqChatCompletion({
      prompt: params.prompt,
      systemInstruction: params.systemInstruction,
      model: cfg.primaryModel,
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      timeoutMs,
      fetchImpl,
    });
    return {
      text,
      model: cfg.primaryModel,
      provider: "groq",
      usedFallback: false,
    };
  } catch (primaryError) {
    // Only fall back on transient upstream failures (503/502/network), never on auth errors
    const isAuthError =
      primaryError instanceof ServerSecurityError &&
      primaryError.code === "GROQ_AUTH_FAILED";
    if (!cfg.fallbackModel || isAuthError) {
      throw primaryError;
    }

    const fallbackText = await invokeGroqChatCompletion({
      prompt: params.prompt,
      systemInstruction: params.systemInstruction,
      model: cfg.fallbackModel,
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      timeoutMs,
      fetchImpl,
    });
    return {
      text: fallbackText,
      model: cfg.fallbackModel,
      provider: "groq",
      usedFallback: true,
    };
  }
}
