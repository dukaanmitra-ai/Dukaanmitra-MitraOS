import crypto from "crypto";
import { ServerSecurityError } from "./firebaseAdmin";
import { withTimeout } from "./guards";

export const MAX_UNAPPROVED_SPENDING = 0;

export const N8N_EVENT_TYPES = [
  "low_stock_alert",
  "payment_reminder",
  "ca_summary",
] as const;

export type N8nEventType = (typeof N8N_EVENT_TYPES)[number];

/**
 * 5-tier RBAC allowlist for n8n workflow triggers and callbacks
 * (super_admin, finance, delivery_lead, sales_rep, client).
 */
export const N8N_ROLE_EVENT_ALLOWLIST: Readonly<
  Record<string, ReadonlySet<N8nEventType>>
> = {
  super_admin: new Set<N8nEventType>(N8N_EVENT_TYPES),
  finance: new Set<N8nEventType>(N8N_EVENT_TYPES),
  client: new Set<N8nEventType>(N8N_EVENT_TYPES),
  delivery_lead: new Set<N8nEventType>(["low_stock_alert", "payment_reminder"]),
  sales_rep: new Set<N8nEventType>(["low_stock_alert"]),
  // Legacy role aliases retained for backward-compatible callback verification
  owner: new Set<N8nEventType>(N8N_EVENT_TYPES),
  developer: new Set<N8nEventType>(N8N_EVENT_TYPES),
  operations: new Set<N8nEventType>(["low_stock_alert", "payment_reminder"]),
  support: new Set<N8nEventType>(["low_stock_alert"]),
};

export interface SignedWebhookHeaders {
  signature: string;
  timestamp: string;
}

export function signN8nWebhookPayload(
  rawBody: string | Buffer,
  secret: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): SignedWebhookHeaders {
  const cleanSecret = (secret || "").trim();
  if (!cleanSecret) {
    throw new ServerSecurityError(
      503,
      "N8N_WEBHOOK_SECRET_MISSING",
      "N8N_WEBHOOK_SECRET is not configured on the server.",
    );
  }

  const ts = String(timestampSec);
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const mac = crypto
    .createHmac("sha256", cleanSecret)
    .update(`${ts}.${bodyStr}`, "utf8")
    .digest("hex");

  return {
    signature: `sha256=${mac}`,
    timestamp: ts,
  };
}

export function verifyN8nWebhookSignature(params: {
  rawBody: string | Buffer;
  signatureHeader?: string;
  timestampHeader?: string;
  secret: string;
  nowSec?: number;
  maxSkewSec?: number;
}): void {
  const cleanSecret = (params.secret || "").trim();
  if (!cleanSecret) {
    throw new ServerSecurityError(
      503,
      "N8N_WEBHOOK_SECRET_MISSING",
      "N8N_WEBHOOK_SECRET is not configured.",
    );
  }

  const sig = (params.signatureHeader || "").trim();
  const tsRaw = (params.timestampHeader || "").trim();
  if (!sig || !tsRaw) {
    throw new ServerSecurityError(
      401,
      "MISSING_WEBHOOK_SIGNATURE",
      "Missing required HMAC webhook signature or timestamp header.",
    );
  }

  const tsNum = Number(tsRaw);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkew = params.maxSkewSec ?? 300;
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > maxSkew) {
    throw new ServerSecurityError(
      401,
      "EXPIRED_WEBHOOK_TIMESTAMP",
      "Webhook timestamp is invalid or outside the allowed replay window.",
    );
  }

  const expected = signN8nWebhookPayload(
    params.rawBody,
    cleanSecret,
    tsNum,
  ).signature;

  const providedBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new ServerSecurityError(
      401,
      "INVALID_WEBHOOK_SIGNATURE",
      "Webhook HMAC-SHA256 signature verification failed.",
    );
  }
}

export function assertN8nRoleAuthorized(
  role: string | undefined,
  eventType: N8nEventType,
): void {
  const normalizedRole = (role || "").trim().toLowerCase();
  const allowedEvents = N8N_ROLE_EVENT_ALLOWLIST[normalizedRole];
  if (!allowedEvents || !allowedEvents.has(eventType)) {
    throw new ServerSecurityError(
      403,
      "N8N_RBAC_FORBIDDEN",
      `Role '${role || "unknown"}' is not authorized to trigger n8n workflow '${eventType}'.`,
    );
  }
}

export function assertZeroUnapprovedSpending(
  payload: Record<string, unknown>,
  humanApproved = false,
): void {
  const spendKeys = [
    "spendAmount",
    "spend_amount",
    "payoutAmount",
    "payout_amount",
    "transferAmount",
    "transfer_amount",
  ];
  for (const key of spendKeys) {
    const val = Number(payload[key] ?? 0);
    if (Number.isFinite(val) && val > MAX_UNAPPROVED_SPENDING && !humanApproved) {
      throw new ServerSecurityError(
        403,
        "UNAPPROVED_SPENDING_BLOCKED",
        `Financial disbursement (${val}) exceeds MAX_UNAPPROVED_SPENDING (${MAX_UNAPPROVED_SPENDING}) without verified human approval.`,
      );
    }
  }
}

export async function dispatchSignedN8nEvent(params: {
  eventType: N8nEventType;
  shopId: string;
  actorId: string;
  actorRole: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  n8nBaseUrl?: string;
  webhookSecret?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{
  webhookUrl: string;
  httpStatus: number;
  signature: string;
  timestamp: string;
  response: unknown;
}> {
  assertN8nRoleAuthorized(params.actorRole, params.eventType);
  assertZeroUnapprovedSpending(params.payload, false);

  const baseUrl = (
    params.n8nBaseUrl ||
    process.env.N8N_WEBHOOK_BASE_URL ||
    "http://n8n:5678/webhook"
  )
    .trim()
    .replace(/\/+$/, "");
  const secret = (
    params.webhookSecret ||
    process.env.N8N_WEBHOOK_SECRET ||
    ""
  ).trim();

  const bodyObj = {
    eventType: params.eventType,
    shopId: params.shopId,
    actorId: params.actorId,
    actorRole: params.actorRole,
    payload: params.payload,
  };
  const rawBody = JSON.stringify(bodyObj);
  const { signature, timestamp } = signN8nWebhookPayload(rawBody, secret);

  const webhookUrl = `${baseUrl}/${params.eventType}`;
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.min(params.timeoutMs ?? 10_000, 10_000);
  const controller = new AbortController();
  const handle = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await withTimeout(
      fetchImpl(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DukaanMitra-Signature": signature,
          "X-DukaanMitra-Timestamp": timestamp,
          "X-Tenant-Id": params.shopId,
          "X-Actor-Role": params.actorRole,
          ...(params.idempotencyKey
            ? { "Idempotency-Key": params.idempotencyKey }
            : {}),
        },
        body: rawBody,
        signal: controller.signal,
      }),
      timeoutMs,
      "n8n webhook dispatch",
    );

    if (res.status === 401 || res.status === 403) {
      throw new ServerSecurityError(
        res.status,
        "N8N_WEBHOOK_REJECTED",
        "n8n webhook rejected the signed request.",
      );
    }

    if (!res.ok) {
      throw new ServerSecurityError(
        502,
        "N8N_UPSTREAM_ERROR",
        `n8n webhook returned HTTP ${res.status}.`,
      );
    }

    const text = await res.text();
    let parsed: unknown = {};
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text.slice(0, 300) };
      }
    }

    return {
      webhookUrl,
      httpStatus: res.status,
      signature,
      timestamp,
      response: parsed,
    };
  } finally {
    clearTimeout(handle);
  }
}
