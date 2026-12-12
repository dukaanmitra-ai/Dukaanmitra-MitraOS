import crypto from 'crypto';
import axios, { AxiosInstance } from 'axios';
import Queue from 'bull';
import { BaseEvent, EventType } from '../events/types';
import { validateExternalServiceUrl } from './url-guard';

export const N8N_SIGNATURE_HEADER = 'X-DukaanMitra-Signature';
export const N8N_TIMESTAMP_HEADER = 'X-DukaanMitra-Timestamp';
export const N8N_EVENT_HEADER = 'X-DukaanMitra-Event';
export const N8N_EVENT_ID_HEADER = 'X-DukaanMitra-Event-Id';

export const N8N_DISPATCHED_EVENT_TYPES: ReadonlySet<EventType> = new Set([
  EventType.BILL_PARSED,
  EventType.SALE_ADD,
  EventType.STOCK_MOVED,
  EventType.STORE_ONBOARDED,
]);

export interface N8nWebhookAuditRecord {
  action: 'n8n:webhook_dispatch';
  eventId: string;
  eventType: string;
  targetUrl: string;
  deliveryStatus: 'DELIVERED' | 'FAILED' | 'SKIPPED';
  statusCode?: number;
  latencyMs: number;
  attempt: number;
  error?: string;
  timestamp: string;
}

export type N8nAuditSink = (record: N8nWebhookAuditRecord) => void | Promise<void>;

export interface N8nWebhookDispatcherConfig {
  baseUrl?: string;
  webhookSecret?: string;
  timeoutMs?: number;
  nodeEnv?: string;
  httpClient?: AxiosInstance;
  auditSink?: N8nAuditSink;
}

export function signN8nWebhookPayload(
  secret: string,
  timestampSeconds: string,
  rawBody: string,
): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSeconds}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}

export function verifyN8nWebhookSignature(params: {
  secret: string;
  timestampSeconds: string;
  rawBody: string;
  signatureHeader: string;
  maxAgeSeconds?: number;
  nowSeconds?: number;
}): boolean {
  const {
    secret,
    timestampSeconds,
    rawBody,
    signatureHeader,
    maxAgeSeconds = 300,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = params;

  if (!secret || !timestampSeconds || !signatureHeader) {
    return false;
  }

  const ts = Number(timestampSeconds);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > maxAgeSeconds) {
    return false;
  }

  const expected = signN8nWebhookPayload(secret, timestampSeconds, rawBody);
  const bufA = Buffer.from(expected, 'utf8');
  const bufB = Buffer.from(signatureHeader, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export class N8nWebhookDispatcher {
  private readonly baseUrl: string | null;
  private readonly webhookSecret: string;
  private readonly http: AxiosInstance;
  private readonly auditSink?: N8nAuditSink;

  constructor(config: N8nWebhookDispatcherConfig = {}) {
    const rawBaseUrl = (config.baseUrl ?? process.env.N8N_WEBHOOK_BASE_URL ?? '').trim();
    const nodeEnv = config.nodeEnv ?? process.env.NODE_ENV;

    if (rawBaseUrl) {
      this.baseUrl = validateExternalServiceUrl('N8N_WEBHOOK_BASE_URL', rawBaseUrl, {
        nodeEnv,
      });
    } else {
      this.baseUrl = null;
    }

    this.webhookSecret = (
      config.webhookSecret ??
      process.env.N8N_WEBHOOK_SECRET ??
      ''
    ).trim();

    if (this.baseUrl && nodeEnv === 'production' && !this.webhookSecret) {
      throw new Error(
        'N8N_WEBHOOK_SECRET must be configured when N8N_WEBHOOK_BASE_URL is enabled in production.',
      );
    }

    this.http =
      config.httpClient ??
      axios.create({
        timeout: config.timeoutMs ?? Number(process.env.N8N_WEBHOOK_TIMEOUT_MS || 10_000),
      });
    this.auditSink = config.auditSink;
  }

  isConfigured(): boolean {
    return this.baseUrl !== null;
  }

  private async emitAudit(record: N8nWebhookAuditRecord): Promise<void> {
    if (this.auditSink) {
      await this.auditSink(record);
      return;
    }
    console.info('[SECURITY_AUDIT]', JSON.stringify(record));
  }

  async process(job: Queue.Job<BaseEvent>): Promise<void> {
    const event = job.data;
    const eventId = event.id || String(job.id || 'unknown');
    const attempt = (job.attemptsMade ?? 0) + 1;

    if (!N8N_DISPATCHED_EVENT_TYPES.has(event.type)) {
      return;
    }

    if (!this.baseUrl) {
      await this.emitAudit({
        action: 'n8n:webhook_dispatch',
        eventId,
        eventType: event.type,
        targetUrl: 'unconfigured',
        deliveryStatus: 'SKIPPED',
        latencyMs: 0,
        attempt,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const slug = event.type.toLowerCase().replace(/_/g, '-');
    const targetUrl = `${this.baseUrl}/${slug}`;
    const timestampSeconds = String(Math.floor(Date.now() / 1000));
    const envelope = {
      id: eventId,
      type: event.type,
      source: event.source,
      payload: event.payload,
      metadata: event.metadata ?? {},
      dispatchedAt: new Date().toISOString(),
    };
    const rawBody = JSON.stringify(envelope);
    const signingKey = this.webhookSecret || 'dev-unsigned-fallback-secret';
    const signature = signN8nWebhookPayload(signingKey, timestampSeconds, rawBody);

    const startedAt = Date.now();
    try {
      const response = await this.http.post(targetUrl, rawBody, {
        headers: {
          'Content-Type': 'application/json',
          [N8N_TIMESTAMP_HEADER]: timestampSeconds,
          [N8N_SIGNATURE_HEADER]: signature,
          [N8N_EVENT_HEADER]: event.type,
          [N8N_EVENT_ID_HEADER]: eventId,
        },
        validateStatus: () => true,
      });

      const latencyMs = Date.now() - startedAt;
      if (response.status >= 200 && response.status < 300) {
        await this.emitAudit({
          action: 'n8n:webhook_dispatch',
          eventId,
          eventType: event.type,
          targetUrl,
          deliveryStatus: 'DELIVERED',
          statusCode: response.status,
          latencyMs,
          attempt,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const errorMessage = `n8n webhook returned HTTP ${response.status}`;
      await this.emitAudit({
        action: 'n8n:webhook_dispatch',
        eventId,
        eventType: event.type,
        targetUrl,
        deliveryStatus: 'FAILED',
        statusCode: response.status,
        latencyMs,
        attempt,
        error: errorMessage,
        timestamp: new Date().toISOString(),
      });
      throw new Error(errorMessage);
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      const errorMessage = err instanceof Error ? err.message : String(err);
      if (!errorMessage.startsWith('n8n webhook returned HTTP')) {
        await this.emitAudit({
          action: 'n8n:webhook_dispatch',
          eventId,
          eventType: event.type,
          targetUrl,
          deliveryStatus: 'FAILED',
          latencyMs,
          attempt,
          error: errorMessage,
          timestamp: new Date().toISOString(),
        });
      }
      throw err;
    }
  }
}
