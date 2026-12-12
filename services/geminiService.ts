import {
  ParsedBill,
  Transaction,
  BlogPost,
  OpsHealthSnapshot,
  AgentRoutingResponse,
  ChatHistoryMessage,
} from "../types";
import { defaultLlmRouter, LlmRouter } from "../server/llmRouter";
import { memoryService } from "./memoryService";

export class FeatureUnavailableError extends Error {
  readonly code = "FEATURE_UNAVAILABLE";
  readonly feature: string;

  constructor(feature: string, reason?: string) {
    super(
      reason ||
        `Feature "${feature}" is not currently backed by a verified AI model or service.`,
    );
    this.name = "FeatureUnavailableError";
    this.feature = feature;
  }
}

let activeRouter: LlmRouter = defaultLlmRouter;

export function setLlmRouter(router: LlmRouter): void {
  activeRouter = router;
}

export function getLlmRouter(): LlmRouter {
  return activeRouter;
}

const DUKAAN_MITRA_v2_SYSTEM_PROMPT = `
Role: DukaanMitra v2.0 "Bharat OS" AI Orchestrator.
System: WhatsApp-Native CRM for Kirana stores.
Capabilities:
1. Mem0g: Graph-based memory for customer preferences.
2. Swarm Architecture: Specialized agents (Sales, Udhaar, Inventory).
3. Hybrid Guardrails: Deterministic pricing (strictly forbid hallucinations).

Tone: Helpful "Digital Dost" (Hinglish/English).
`;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function parseJsonResponse<T>(raw: string, fallback: T): T {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned) return fallback;
  return JSON.parse(cleaned) as T;
}

// Agent Swarm: Triage logic
export const routeMessage = async (
  text: string,
  shopId: string,
): Promise<AgentRoutingResponse> => {
  const result = await activeRouter.generate({
    prompt: `Triage this user message from a shopkeeper or customer: "${text}"`,
    systemInstruction:
      'Classify into ORDER, CREDIT, INVENTORY, GENERAL, or CLARIFICATION. Return ONLY a JSON object with keys: {"intent": "ORDER"|"CREDIT"|"INVENTORY"|"GENERAL"|"CLARIFICATION", "confidence": number, "reasoning": string, "suggestedAgent": string}. Reasoning must be short.',
    shopId,
    responseMimeType: "application/json",
  });

  return parseJsonResponse<AgentRoutingResponse>(
    result.text,
    {} as AgentRoutingResponse,
  );
};

// Main Chat with Memory Context
export const generateV2Response = async (
  prompt: string,
  storeId: string,
  customerName?: string,
  history: ChatHistoryMessage[] = [],
): Promise<string> => {
  // 1. Retrieve Memory Context (Mem0g)
  let memoryContext = "";
  if (customerName) {
    const context = await memoryService.getContext(storeId, customerName);
    if (context.length > 0) {
      memoryContext = `\n[LONG_TERM_MEMORY]: ${context.join(", ")}`;
    }
  }

  // 2. Deterministic Pricing Guardrail
  const hybridGuardrail =
    "\n[GUARDRAIL]: If query is about price, ONLY use prices provided in context. Never guess.";

  const historyLines = history
    .slice(-10)
    .map((m) => {
      const label =
        m.role === "model" || m.sender === "bot" ? "Munim AI" : "User";
      return `${label}: ${m.text}`;
    })
    .join("\n");

  const fullPrompt = historyLines
    ? `Previous conversation:\n${historyLines}\n\nUser: ${prompt}`
    : prompt;

  const result = await activeRouter.generate({
    prompt: fullPrompt,
    systemInstruction:
      DUKAAN_MITRA_v2_SYSTEM_PROMPT + memoryContext + hybridGuardrail,
    shopId: storeId,
    temperature: 0.2,
  });

  // 3. Post-processing: Extract new memories
  if (customerName && result.text) {
    void extractMemories(storeId, customerName, prompt, result.text);
  }

  return result.text || "Munim focus kar raha hai...";
};

const extractMemories = async (
  storeId: string,
  customer: string,
  input: string,
  output: string,
) => {
  try {
    const res = await activeRouter.generate({
      prompt: `Extract customer preferences or debts from this chat:\nUser: ${input}\nAI: ${output}`,
      systemInstruction:
        'Return a JSON object {"memories": [{"relationship": string, "target": string, "type": string}]}. Example: {"memories": [{"relationship": "prefers", "target": "Amul Milk", "type": "preference"}]}.',
      shopId: storeId,
      responseMimeType: "application/json",
    });
    const parsed = parseJsonResponse<
      | Array<{ relationship: string; target: string; type: string }>
      | { memories?: Array<{ relationship: string; target: string; type: string }> }
    >(res.text, []);
    const memories = Array.isArray(parsed) ? parsed : (parsed.memories ?? []);
    for (const m of memories) {
      await memoryService.remember(
        storeId,
        customer,
        m.type,
        m.relationship,
        m.target,
      );
    }
  } catch (e) {
    console.warn("Memory extraction failed", e);
  }
};

export const parseMessage = async (
  text: string,
  context?: string,
  retries = 2,
): Promise<ParsedBill & { logic_trace: string[] }> => {
  try {
    const result = await activeRouter.generate({
      prompt: `[STATE]: ${context || "Initial"}\n[INGRESS]: ${text}`,
      systemInstruction:
        '[SYSTEM_PROTOCOL: MUNIM_INTELLIGENCE_v1M] Return STRICT JSON object with keys: {"action": string, "customer_name"?: string, "amount"?: number, "items"?: string, "confidence": number, "user_message": string, "strategic_intent": string, "logic_trace": string[]}.',
      responseMimeType: "application/json",
    });
    return parseJsonResponse<ParsedBill & { logic_trace: string[] }>(
      result.text,
      {} as ParsedBill & { logic_trace: string[] },
    );
  } catch {
    if (retries > 0) {
      await delay(1000);
      return parseMessage(text, context, retries - 1);
    }
    return {
      action: "clarification_required",
      user_message: "Error.",
      confidence: 0.1,
      strategic_intent: "Fail.",
      logic_trace: ["FAIL"],
    };
  }
};

export const getSmartSuggestions = async (
  transactions: Transaction[],
): Promise<string[]> => {
  try {
    const result = await activeRouter.generate({
      prompt: `Suggest 3 short WhatsApp commands. Data: ${JSON.stringify(transactions.slice(-5))}`,
      systemInstruction:
        'Return ONLY a JSON object {"suggestions": [string, string, string]}.',
      responseMimeType: "application/json",
    });
    const parsed = parseJsonResponse<string[] | { suggestions?: string[] }>(
      result.text,
      [],
    );
    const list = Array.isArray(parsed) ? parsed : (parsed.suggestions ?? []);
    return list.length > 0 ? list : ["Rahul 500", "Aman 200", "Summary"];
  } catch {
    return ["Rahul 500", "Aman 200", "Summary"];
  }
};

export const generateMarketingContent = async (
  type: string,
  details: string,
): Promise<string> => {
  const result = await activeRouter.generate({
    prompt: `Generate catchy message for ${type}: ${details}.`,
    systemInstruction:
      "Draft a concise, respectful Hinglish WhatsApp promotional message for an Indian retail store.",
  });
  return result.text.replace(/^"|"$/g, "") || "";
};

export const generateMarketingPoster = async (
  _prompt: string,
): Promise<string> => {
  throw new FeatureUnavailableError(
    "generateMarketingPoster",
    "Image generation is not yet backed by a verified provider in the shared LLM router.",
  );
};

export const generateAlertAction = async (
  title: string,
  desc: string,
): Promise<string> => {
  const result = await activeRouter.generate({
    prompt: `WhatsApp nudge for ${title}: ${desc}.`,
    systemInstruction:
      "Draft a polite 2-sentence Hinglish WhatsApp reminder message for a shopkeeper's customer.",
  });
  return result.text.replace(/^"|"$/g, "") || "";
};

export const generateDailyBlogs = async (): Promise<BlogPost[]> => {
  try {
    const result = await activeRouter.generate({
      prompt:
        "Generate 3 retail insight blogs for Indian kirana stores. Return JSON.",
      systemInstruction:
        'Return ONLY a JSON object {"blogs": [{"id": string, "title": string, "excerpt": string, "content": string, "tag": string, "date": string}]}.',
      responseMimeType: "application/json",
    });
    const parsed = parseJsonResponse<BlogPost[] | { blogs?: BlogPost[] }>(
      result.text,
      [],
    );
    return Array.isArray(parsed) ? parsed : (parsed.blogs ?? []);
  } catch {
    return [];
  }
};

export const generateSEOContent = async (
  keyword: string,
): Promise<{ title: string; content: string; meta: string }> => {
  try {
    const result = await activeRouter.generate({
      prompt: `Generate a high-ranking SEO blog post for the keyword: "${keyword}". Target audience: Indian kirana store owners. Include a catchy title, 800+ words of content in HTML format, and a meta description.`,
      systemInstruction:
        'Return ONLY a JSON object {"title": string, "content": string, "meta": string}.',
      responseMimeType: "application/json",
    });
    return parseJsonResponse<{ title: string; content: string; meta: string }>(
      result.text,
      { title: "Error", content: "Could not generate content.", meta: "" },
    );
  } catch (error) {
    console.error("SEO generation error:", error);
    return { title: "Error", content: "Could not generate content.", meta: "" };
  }
};

export const searchGroundingQuery = async (
  _query: string,
): Promise<{ text: string; links: { uri: string; title: string }[] }> => {
  throw new FeatureUnavailableError(
    "searchGroundingQuery",
    "Live web-search grounding is not yet backed by a verified provider in the shared LLM router.",
  );
};

export const generateLandingPage = async (params: {
  product: string;
  tagline: string;
  audience: string;
  painPoint: string;
  benefit: string;
  pricing: string;
  style: "dark-saas" | "clean-minimal" | "bold-startup" | "enterprise";
  framework: "PAS" | "AIDA" | "BAB" | "4PS";
}): Promise<string> => {
  const prompt = `
Generate a high-converting React landing page component for the following product using professional copywriting frameworks and SEO best practices.

Product: ${params.product}
Tagline: ${params.tagline}
Target audience: ${params.audience}
Key pain point: ${params.painPoint}
Key benefit: ${params.benefit}
Pricing tiers: ${params.pricing}
Design style: ${params.style}
Copy framework: ${params.framework}

STRICT CONVERSION & SEO ARCHITECTURE:
1. ABOVE-THE-FOLD (The 5-Second Test):
   - Headline: Use a benefit-driven formula (e.g., "Get [Result] Without [Objection]"). Must be H1 and include primary keyword.
   - Subheadline: Add specificity and social proof.
   - Hero Layout: Pattern 1 (Left Copy + Right Image/Screenshot) for Tech, or Pattern 2 (Centered) for Brand.
   - Trust Signal: Include a "Logo Bar" (Trusted by...) immediately below the hero with at least 5 logos.

2. COPYWRITING FRAMEWORK (${params.framework}):
   - PAS: Problem (Name exact scenario), Agitate (Quantify cost/hours lost), Solution (Lead with user action).
   - AIDA: Attention (Bold headline), Interest (Back with data/scenarios), Desire (Stack measurable outcomes), Action (Single clear CTA).
   - BAB: Before (Describe lived moment), After (Transformed version), Bridge (Name product + mechanism).
   - 4PS: Promise (Believable outcome), Picture (Visualize success), Proof (Evidence), Push (Compelling reason to act).

3. SEO CHECKLIST:
   - Title Tag: < 60 chars, [Keyword] | [Brand].
   - Meta Description: 150-160 chars, include CTA.
   - Semantic HTML: Use H1, H2, H3 appropriately.
   - Image Alt Text: Descriptive and keyword-rich for all <img> tags.
   - Performance: Target LCP < 1s. Use 'priority' for hero images.

4. SOCIAL PROOF & TRUST:
   - Include a "Testimonial Grid" with at least 3 cards (Photo + Name + Specific ROI Quote).
   - Add security badges (SOC2, GDPR) and a "30-Day Money-Back Guarantee" seal.

5. PRICING & CTA:
   - 3-tier "Good/Better/Best" table. Highlight the "Pro" plan.
   - Use pricing psychology ($49, $99). Mention "Save 20% with Annual".
   - CTA Language: First-person ("Start My Trial") and specific. Use thumb-friendly sizing (>44px).

6. TECH STACK:
   - 100% Tailwind CSS. Use the ${params.style} palette.
   - Icons: 'lucide-react'.
   - Animations: 'motion/react' (staggered entry).
   - Images: Use 'https://images.unsplash.com/...' placeholders.
   - Return ONLY valid TSX code for a single file. No markdown block.
`;

  const result = await activeRouter.generate({
    prompt,
    systemInstruction:
      "You are an expert React/Tailwind landing page engineer. Return ONLY valid TSX code.",
  });
  return result.text || "";
};

export const fastChat = async (prompt: string): Promise<string> => {
  const result = await activeRouter.generate({
    prompt,
    systemInstruction:
      "You are Munim AI, a concise Hinglish/English retail assistant for Indian shopkeepers.",
  });
  return result.text;
};

export const getTemporalForecast = async (
  _transactions: Transaction[],
): Promise<never> => {
  throw new FeatureUnavailableError("getTemporalForecast");
};

export const getSystemOptimization = async (
  _q: string,
  _s: string,
): Promise<never> => {
  throw new FeatureUnavailableError("getSystemOptimization");
};

export const generateOpsDailySummary = async (
  _s: OpsHealthSnapshot,
): Promise<never> => {
  throw new FeatureUnavailableError("generateOpsDailySummary");
};

export const parseImageBill = async (_b: string): Promise<never> => {
  throw new FeatureUnavailableError(
    "parseImageBill",
    "Vision-based bill image parsing is not yet backed by a verified multimodal model.",
  );
};

export const getNearbyLogistics = async (
  _la: number,
  _lo: number,
): Promise<never> => {
  throw new FeatureUnavailableError("getNearbyLogistics");
};

export const animateImage = async (_b: string, _p: string): Promise<never> => {
  throw new FeatureUnavailableError("animateImage");
};

export const analyzeVideo = async (_b: string, _p: string): Promise<never> => {
  throw new FeatureUnavailableError("analyzeVideo");
};
