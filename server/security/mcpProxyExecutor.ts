import crypto from "crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import type { TenantBoundToolContext } from "./aiMcpGuard";
import { getFirebaseAdmin, ServerSecurityError } from "./firebaseAdmin";
import { withTimeout } from "./guards";

export type AiToolExecutor = (
  ctx: TenantBoundToolContext,
  toolName: string,
  validatedArgs: Record<string, unknown>,
) => Promise<unknown>;

export interface SignedMcpHeaders {
  encodedContext: string;
  signatureHex: string;
  exp: number;
}

export interface McpProxyOptions {
  baseUrl?: string;
  secret?: string;
  timeoutMs?: number;
  ttlSeconds?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

const MAX_MCP_CONTEXT_TTL_SECONDS = 60;
const DEFAULT_MCP_TIMEOUT_MS = 15_000;
const BLOCKED_SHOP_STATUSES = new Set([
  "locked",
  "suspended",
  "cancelled",
  "integrity_lock",
]);

const MCP_PROXIED_TOOLS = new Set([
  "get_inventory_summary",
  "detect_stockout_risk",
  "get_compliance_deadlines",
  "create_purchase_order_draft",
  "approve_purchase_order",
]);

/**
 * Signs a TenantBoundToolContext into `x-mcp-context` (URL-safe base64 JSON) and
 * `x-mcp-signature` (HMAC-SHA256 hex digest) matching `verify_signed_mcp_context`
 * in `apps/ai-services/mcp_server.py`.
 *
 * Enforces a hard upper bound of 60 seconds on token expiry to prevent replay.
 */
export function signMcpContext(
  ctx: TenantBoundToolContext,
  secret: string,
  options: { nowMs?: number; ttlSeconds?: number } = {},
): SignedMcpHeaders {
  const cleanSecret = secret.trim();
  if (!cleanSecret) {
    throw new ServerSecurityError(
      503,
      "MCP_NOT_CONFIGURED",
      "MCP tool gateway is not configured.",
    );
  }

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const requestedTtl = options.ttlSeconds ?? MAX_MCP_CONTEXT_TTL_SECONDS;
  const ttlSeconds = Math.min(
    MAX_MCP_CONTEXT_TTL_SECONDS,
    Math.max(1, Math.floor(requestedTtl)),
  );
  const exp = nowSec + ttlSeconds;

  const payload = {
    uid: ctx.uid,
    role: ctx.role,
    tenant_id: ctx.shopId,
    exp,
    human_approved: ctx.humanApproved === true,
  };

  const encodedContext = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signatureHex = crypto
    .createHmac("sha256", cleanSecret)
    .update(encodedContext, "utf8")
    .digest("hex");

  return { encodedContext, signatureHex, exp };
}

function unwrapMcpToolResponse(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") {
    return raw;
  }
  const rec = raw as {
    content?: Array<{ type?: unknown; text?: unknown }>;
  };
  if (
    Array.isArray(rec.content) &&
    rec.content.length > 0 &&
    rec.content[0]?.type === "text" &&
    typeof rec.content[0]?.text === "string"
  ) {
    try {
      return JSON.parse(rec.content[0].text);
    } catch {
      return rec.content[0].text;
    }
  }
  return raw;
}

/**
 * Creates a signed HMAC-SHA256 HTTP proxy client targeting
 * `POST /api/v1/mcp/tools/call` in `apps/ai-services/mcp_server.py`.
 *
 * Fails closed with HTTP 503 if `MCP_GATEWAY_SECRET` or upstream base URL is missing.
 */
export function createMcpProxyClient(
  options: McpProxyOptions = {},
): AiToolExecutor {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? fetch;

  return async (ctx, toolName, validatedArgs) => {
    const secret = (
      options.secret ??
      process.env.MCP_GATEWAY_SECRET ??
      ""
    ).trim();
    const rawBaseUrl = (
      options.baseUrl ??
      process.env.MCP_GATEWAY_URL ??
      process.env.AI_SERVICE_URL ??
      ""
    ).trim();
    const baseUrl = rawBaseUrl.replace(/\/+$/, "");

    if (!secret || !baseUrl) {
      throw new ServerSecurityError(
        503,
        "MCP_NOT_CONFIGURED",
        "MCP tool gateway is not configured.",
        !secret
          ? "MCP_GATEWAY_SECRET is missing."
          : "MCP_GATEWAY_URL / AI_SERVICE_URL is missing.",
      );
    }

    const { encodedContext, signatureHex } = signMcpContext(ctx, secret, {
      nowMs: options.nowMs ? options.nowMs() : Date.now(),
      ttlSeconds: options.ttlSeconds,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await withTimeout(
        fetchFn(`${baseUrl}/api/v1/mcp/tools/call`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-mcp-context": encodedContext,
            "x-mcp-signature": signatureHex,
          },
          body: JSON.stringify({
            tool_name: toolName,
            arguments: validatedArgs,
          }),
          signal: controller.signal,
        }),
        timeoutMs,
        `MCP tool "${toolName}"`,
      );

      if (response.status === 401 || response.status === 403) {
        throw new ServerSecurityError(
          response.status,
          "MCP_AUTHORIZATION_FAILED",
          "Not authorized to execute this MCP tool.",
        );
      }

      if (response.status === 404) {
        throw new ServerSecurityError(
          404,
          "MCP_RESOURCE_NOT_FOUND",
          "Requested resource was not found in MCP backend.",
        );
      }

      if (response.status === 429) {
        throw new ServerSecurityError(
          429,
          "RATE_LIMIT_EXCEEDED",
          "MCP tool rate limit exceeded. Please wait before retrying.",
        );
      }

      if (response.status === 503) {
        throw new ServerSecurityError(
          503,
          "MCP_NOT_CONFIGURED",
          "MCP tool gateway is temporarily unavailable.",
        );
      }

      if (!response.ok) {
        throw new ServerSecurityError(
          502,
          "MCP_UPSTREAM_ERROR",
          "MCP tool gateway returned an upstream error.",
        );
      }

      const data = await response.json();
      return unwrapMcpToolResponse(data);
    } catch (error) {
      if (error instanceof ServerSecurityError) {
        throw error;
      }
      throw new ServerSecurityError(
        502,
        "MCP_UPSTREAM_UNREACHABLE",
        "Failed to reach MCP tool gateway.",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      clearTimeout(timer);
    }
  };
}

function normalizePhoneForLedger(rawPhone: string): string {
  const digitsOnly = rawPhone.replace(/\D/g, "");
  if (digitsOnly.length === 12 && digitsOnly.startsWith("91")) {
    return digitsOnly.slice(2);
  }
  if (digitsOnly.length === 11 && digitsOnly.startsWith("0")) {
    return digitsOnly.slice(1);
  }
  return digitsOnly || rawPhone.trim();
}

/**
 * Executes `add_ledger_entry_proposal` against Firestore (`shops/{shopId}/ledger`
 * and `shops/{shopId}/customers/{customerPhone}`) using Firebase Admin SDK.
 */
export async function executeFirestoreLedgerEntry(
  ctx: TenantBoundToolContext,
  validatedArgs: Record<string, unknown>,
  deps: { db?: Firestore } = {},
): Promise<Record<string, unknown>> {
  if (!ctx.humanApproved) {
    throw new ServerSecurityError(
      403,
      "HUMAN_APPROVAL_REQUIRED",
      "Ledger write requires verified human approval.",
    );
  }

  const db = deps.db ?? getFirebaseAdmin().db;
  const customerPhone = normalizePhoneForLedger(
    String(validatedArgs.customerPhone ?? ""),
  );
  const amount = Number(validatedArgs.amount);
  const type = validatedArgs.type === "payment" ? "payment" : "credit";
  const rawItem =
    typeof validatedArgs.item === "string" ? validatedArgs.item.trim() : "";
  const cleanItem = rawItem || "Saman";
  const suppliedCustomerName =
    typeof validatedArgs.customerName === "string"
      ? validatedArgs.customerName.trim()
      : "";

  const shopRef = db.collection("shops").doc(ctx.shopId);
  const customerRef = shopRef.collection("customers").doc(customerPhone);
  const ledgerRef = shopRef.collection("ledger").doc();
  const entryId = ledgerRef.id;

  const resolvedCustomerName = await db.runTransaction(async (tx) => {
    const shopSnap = await tx.get(shopRef);
    if (!shopSnap.exists) {
      throw new ServerSecurityError(
        404,
        "SHOP_NOT_FOUND",
        `Shop "${ctx.shopId}" was not found.`,
      );
    }

    const shopStatus = String(shopSnap.data()?.status ?? "active");
    if (BLOCKED_SHOP_STATUSES.has(shopStatus)) {
      throw new ServerSecurityError(
        403,
        "SHOP_LOCKED",
        `Cannot record ledger entry while shop status is "${shopStatus}".`,
      );
    }

    const customerSnap = await tx.get(customerRef);
    const existingData = customerSnap.exists ? (customerSnap.data() ?? {}) : null;
    const existingName =
      typeof existingData?.name === "string" ? existingData.name.trim() : "";
    const customerName =
      suppliedCustomerName ||
      existingName ||
      `Grahak ${customerPhone.slice(-4)}`;

    const udhaarDelta = type === "credit" ? amount : -amount;

    tx.set(ledgerRef, {
      id: entryId,
      shop_id: ctx.shopId,
      actorId: ctx.uid,
      customerPhone,
      customerName,
      amount,
      item: cleanItem,
      type,
      source: "app-ai",
      createdAt: FieldValue.serverTimestamp(),
    });

    if (!customerSnap.exists) {
      tx.set(customerRef, {
        shop_id: ctx.shopId,
        phone: customerPhone,
        name: customerName,
        totalUdhaar: udhaarDelta,
        total_spent: amount,
        visit_count: 1,
        status: "NEW",
        first_visit: FieldValue.serverTimestamp(),
        last_visit: FieldValue.serverTimestamp(),
        ...(type === "payment"
          ? { lastPaymentDate: FieldValue.serverTimestamp(), reminderCount: 0 }
          : {}),
        created_at: FieldValue.serverTimestamp(),
        updated_at: FieldValue.serverTimestamp(),
      });
    } else {
      const nextVisits =
        (typeof existingData?.visit_count === "number"
          ? existingData.visit_count
          : 0) + 1;
      const nextStatus = nextVisits >= 5 ? "LOYAL" : "REGULAR";

      tx.update(customerRef, {
        totalUdhaar: FieldValue.increment(udhaarDelta),
        total_spent: FieldValue.increment(amount),
        visit_count: FieldValue.increment(1),
        status: nextStatus,
        last_visit: FieldValue.serverTimestamp(),
        updated_at: FieldValue.serverTimestamp(),
        ...(type === "payment"
          ? { lastPaymentDate: FieldValue.serverTimestamp(), reminderCount: 0 }
          : {}),
      });
    }

    return customerName;
  });

  return {
    id: entryId,
    shopId: ctx.shopId,
    customerPhone,
    customerName: resolvedCustomerName,
    amount,
    item: cleanItem,
    type,
    source: "app-ai",
    actorId: ctx.uid,
  };
}

/**
 * Default production AI tool executor:
 * - Routes MCP inventory, compliance, and purchase order tools through the signed HMAC MCP proxy.
 * - Routes `add_ledger_entry_proposal` to Firestore `shops/{shopId}/ledger` via Firebase Admin.
 */
export function createDefaultAiToolExecutor(
  options: McpProxyOptions & { firestoreDb?: Firestore } = {},
): AiToolExecutor {
  const mcpProxy = createMcpProxyClient(options);

  return async (ctx, toolName, validatedArgs) => {
    if (MCP_PROXIED_TOOLS.has(toolName)) {
      return mcpProxy(ctx, toolName, validatedArgs);
    }

    if (toolName === "add_ledger_entry_proposal") {
      return executeFirestoreLedgerEntry(ctx, validatedArgs, {
        db: options.firestoreDb,
      });
    }

    throw new ServerSecurityError(
      403,
      "TOOL_NOT_ALLOWED",
      `AI tool "${toolName}" is not supported by the live executor.`,
    );
  };
}
