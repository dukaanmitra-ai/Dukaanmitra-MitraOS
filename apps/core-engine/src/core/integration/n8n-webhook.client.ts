import axios, { AxiosInstance } from 'axios';
import crypto from 'crypto';
import net from 'net';

export interface N8nWebhookConfig {
  signingSecret: string;
  allowedHosts?: string[];
  timeoutMs?: number;
  maxCallbackAgeSec?: number;
}

export interface N8nDispatchInput {
  url: string;
  loopId: string;
  runId: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  workspaceAllowedHosts?: string[];
  signingSecretOverride?: string;
}

export interface N8nDispatchResult {
  ok: boolean;
  status: number;
  signature: string;
  timestamp: string;
  idempotencyKey: string;
  responseBody?: unknown;
  error?: string;
}

export interface N8nCallbackVerificationResult {
  valid: boolean;
  reason?: string;
}

const DEFAULT_ALLOWED_HOSTS = [
  'hooks.n8n.dukaanops.in',
  'n8n.dukaanops.in',
  'n8n.dukaanmitra.in',
  'hooks.n8n.dukaanmitra.in',
];

function isPrivateOrLoopbackIp(host: string): boolean {
  const cleaned = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost') || cleaned.endsWith('.local')) {
    return true;
  }
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    const parts = cleaned.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    return false;
  }
  if (ipVersion === 6) {
    return (
      cleaned === '::1' ||
      cleaned === '::' ||
      cleaned.startsWith('fc') ||
      cleaned.startsWith('fd') ||
      cleaned.startsWith('fe80')
    );
  }
  return false;
}

function hostMatchesAllowlist(hostname: string, allowlist: string[]): boolean {
  const normalizedHost = hostname.toLowerCase();
  return allowlist.some((pattern) => {
    const cleanPattern = pattern.trim().toLowerCase();
    if (!cleanPattern) return false;
    if (cleanPattern.startsWith('*.')) {
      const suffix = cleanPattern.slice(1); // ".example.com"
      return normalizedHost.endsWith(suffix) && normalizedHost.length > suffix.length;
    }
    return normalizedHost === cleanPattern;
  });
}

/**
 * Validates that an outbound n8n webhook URL uses HTTPS, does not point to
 * private/loopback addresses, and matches the workspace host allowlist (SSRF guard).
 */
export function validateN8nWebhookUrl(
  rawUrl: string,
  workspaceAllowedHosts?: string[],
): { valid: true; url: URL } | { valid: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, error: 'Invalid webhook URL format.' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Outbound n8n webhook URLs must use HTTPS.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Webhook URL must not contain embedded credentials.' };
  }

  if (!parsed.hostname || isPrivateOrLoopbackIp(parsed.hostname)) {
    return { valid: false, error: 'Webhook target host is blocked by SSRF policy.' };
  }

  const envHosts = (process.env.N8N_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);

  const allowlist =
    workspaceAllowedHosts && workspaceAllowedHosts.length > 0
      ? workspaceAllowedHosts
      : envHosts.length > 0
        ? envHosts
        : DEFAULT_ALLOWED_HOSTS;

  if (!hostMatchesAllowlist(parsed.hostname, allowlist)) {
    return {
      valid: false,
      error: `Webhook host '${parsed.hostname}' is not in the workspace n8n allowlist.`,
    };
  }

  return { valid: true, url: parsed };
}

/**
 * Computes a deterministic idempotency key so Bull retries never duplicate
 * financial or inventory mutations in n8n.
 */
export function computeDeterministicIdempotencyKey(
  loopId: string,
  executionWindowKey: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`${loopId}:${executionWindowKey}`)
    .digest('hex');
}

/**
 * Signs a canonical request body with HMAC-SHA256 over `${timestamp}.${rawBody}`.
 */
export function signN8nPayload(
  rawBody: string,
  timestampSec: string,
  secret: string,
): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}

/**
 * Verifies an inbound n8n completion callback using constant-time HMAC-SHA256
 * comparison and replay window enforcement.
 */
export function verifyN8nCallbackSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  timestampHeader: string | undefined,
  secret: string,
  maxAgeSec = 300,
  nowSec = Math.floor(Date.now() / 1000),
): N8nCallbackVerificationResult {
  if (!secret || !secret.trim()) {
    return { valid: false, reason: 'Webhook signing secret is not configured.' };
  }
  if (!signatureHeader || !timestampHeader) {
    return { valid: false, reason: 'Missing X-DukaanMitra-Signature or X-DukaanMitra-Timestamp header.' };
  }

  const parsedTs = Number(timestampHeader.trim());
  if (!Number.isFinite(parsedTs) || Math.abs(nowSec - parsedTs) > maxAgeSec) {
    return { valid: false, reason: 'Callback timestamp is outside the allowed replay window.' };
  }

  const expected = signN8nPayload(rawBody, timestampHeader.trim(), secret.trim());
  const provided = signatureHeader.trim();

  const bufA = Buffer.from(expected, 'utf8');
  const bufB = Buffer.from(provided, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return { valid: false, reason: 'Invalid HMAC-SHA256 callback signature.' };
  }

  return { valid: true };
}

export class N8nWebhookClient {
  private readonly http: AxiosInstance;
  private readonly signingSecret: string;
  private readonly allowedHosts: string[];
  private readonly maxCallbackAgeSec: number;

  constructor(config: N8nWebhookConfig, httpClient?: AxiosInstance) {
    this.signingSecret = config.signingSecret;
    this.allowedHosts = config.allowedHosts ?? [];
    this.maxCallbackAgeSec = config.maxCallbackAgeSec ?? 300;
    this.http =
      httpClient ??
      axios.create({
        timeout: config.timeoutMs ?? 10000,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'DukaanMitra-LoopOrchestrator/1.0',
        },
        validateStatus: () => true,
      });
  }

  validateUrl(rawUrl: string, workspaceAllowedHosts?: string[]) {
    const hosts =
      workspaceAllowedHosts && workspaceAllowedHosts.length > 0
        ? workspaceAllowedHosts
        : this.allowedHosts.length > 0
          ? this.allowedHosts
          : undefined;
    return validateN8nWebhookUrl(rawUrl, hosts);
  }

  verifyCallback(
    rawBody: string,
    signatureHeader: string | undefined,
    timestampHeader: string | undefined,
    nowSec?: number,
  ): N8nCallbackVerificationResult {
    return verifyN8nCallbackSignature(
      rawBody,
      signatureHeader,
      timestampHeader,
      this.signingSecret,
      this.maxCallbackAgeSec,
      nowSec,
    );
  }

  async dispatch(input: N8nDispatchInput): Promise<N8nDispatchResult> {
    const validation = this.validateUrl(input.url, input.workspaceAllowedHosts);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    const secret = (input.signingSecretOverride || this.signingSecret || '').trim();
    if (!secret) {
      throw new Error('N8N_WEBHOOK_SIGNING_SECRET is required to dispatch signed webhooks.');
    }

    const timestamp = String(Math.floor(Date.now() / 1000));
    const envelope = {
      loopId: input.loopId,
      runId: input.runId,
      idempotencyKey: input.idempotencyKey,
      timestamp,
      payload: input.payload,
    };
    const rawBody = JSON.stringify(envelope);
    const signature = signN8nPayload(rawBody, timestamp, secret);

    const response = await this.http.post(validation.url.toString(), rawBody, {
      headers: {
        'Content-Type': 'application/json',
        'X-DukaanMitra-Signature': signature,
        'X-DukaanMitra-Timestamp': timestamp,
        'X-Idempotency-Key': input.idempotencyKey,
      },
    });

    const ok = response.status >= 200 && response.status < 300;
    return {
      ok,
      status: response.status,
      signature,
      timestamp,
      idempotencyKey: input.idempotencyKey,
      responseBody: response.data,
      ...(ok ? {} : { error: `n8n webhook returned HTTP ${response.status}` }),
    };
  }
}
