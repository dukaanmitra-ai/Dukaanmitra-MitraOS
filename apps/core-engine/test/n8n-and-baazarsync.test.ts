import assert from 'assert';
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import axios from 'axios';
import {
  DEAD_LETTER_QUEUE_NAME,
  EventRouter,
  InMemoryQueue,
  N8N_DISPATCHER_QUEUE_NAME,
} from '../src/core/events/event-router';
import { EventStore } from '../src/core/events/event-store';
import { EventSource, EventType } from '../src/core/events/types';
import {
  N8N_EVENT_HEADER,
  N8N_EVENT_ID_HEADER,
  N8N_SIGNATURE_HEADER,
  N8N_TIMESTAMP_HEADER,
  N8nWebhookAuditRecord,
  N8nWebhookDispatcher,
  verifyN8nWebhookSignature,
} from '../src/core/integration/n8n-webhook.dispatcher';
import { validateExternalServiceUrl } from '../src/core/integration/url-guard';
import { mountBaazarSyncAndSyncRoutes } from '../src/api/routes/integration-mounting';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withExpressServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function runTests() {
  process.env.DB_MODE = 'memory';
  process.env.QUEUE_MODE = 'memory';
  console.log('🧪 Starting n8n Webhook Dispatcher & BaazarSync Route Mounting Test Suite...\n');

  // 1. Startup URL validation rejects localhost in production
  assert.throws(
    () =>
      validateExternalServiceUrl('N8N_WEBHOOK_BASE_URL', 'http://localhost:5678/webhook', {
        nodeEnv: 'production',
      }),
    /cannot target localhost/,
    'Production must reject localhost N8N_WEBHOOK_BASE_URL',
  );
  assert.throws(
    () =>
      validateExternalServiceUrl('BAAZARSYNC_API_URL', 'http://127.0.0.1:4000', {
        nodeEnv: 'production',
      }),
    /cannot target localhost/,
    'Production must reject 127.0.0.1 BAAZARSYNC_API_URL',
  );
  assert.strictEqual(
    validateExternalServiceUrl('N8N_WEBHOOK_BASE_URL', 'https://n8n.dukaanmitra.in/webhook/', {
      nodeEnv: 'production',
    }),
    'https://n8n.dukaanmitra.in/webhook',
    'Valid production HTTPS URL should normalize cleanly',
  );
  console.log('✓ 1. Startup URL validation rejects localhost in production');

  // 2. Signed HMAC-SHA256 webhook delivery for SALE_ADD and BILL_PARSED via EventRouter
  {
    const received: Array<{
      path: string;
      headers: http.IncomingHttpHeaders;
      rawBody: string;
    }> = [];
    const secret = 'test-n8n-hmac-secret';

    const webhookServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        received.push({
          path: req.url || '',
          headers: req.headers,
          rawBody: body,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
    const { port } = webhookServer.address() as AddressInfo;

    try {
      const store = new EventStore();
      const router = new EventRouter(store, 'memory', { attempts: 3, backoffDelayMs: 10 });
      const audits: N8nWebhookAuditRecord[] = [];
      const dispatcher = new N8nWebhookDispatcher({
        baseUrl: `http://127.0.0.1:${port}/webhook`,
        webhookSecret: secret,
        nodeEnv: 'test',
        auditSink: (record) => {
          audits.push(record);
        },
      });

      const n8nQueue = router.getQueue(N8N_DISPATCHER_QUEUE_NAME)!;
      assert(n8nQueue, 'n8n_dispatcher queue must be initialized');
      n8nQueue.process(async (job) => {
        await dispatcher.process(job);
      });

      await router.route({
        id: 'evt-sale-1',
        type: EventType.SALE_ADD,
        source: EventSource.APP,
        payload: { amount: 450, mode: 'UPI', customerName: 'Ramesh' },
      });

      await router.route({
        id: 'evt-bill-1',
        type: EventType.BILL_PARSED,
        source: EventSource.WHATSAPP,
        payload: { amount: 220, items: ['Atta 5kg'] },
      });

      await delay(100);
      assert.strictEqual(received.length, 2, 'Both SALE_ADD and BILL_PARSED must dispatch to n8n');

      for (const req of received) {
        const sig = String(req.headers[N8N_SIGNATURE_HEADER.toLowerCase()] || '');
        const ts = String(req.headers[N8N_TIMESTAMP_HEADER.toLowerCase()] || '');
        const evtType = String(req.headers[N8N_EVENT_HEADER.toLowerCase()] || '');
        const evtId = String(req.headers[N8N_EVENT_ID_HEADER.toLowerCase()] || '');

        assert(sig.startsWith('sha256='), 'Signature header must use sha256= prefix');
        assert(ts.length > 0, 'Timestamp header must be present');
        assert(evtType === EventType.SALE_ADD || evtType === EventType.BILL_PARSED);
        assert(evtId.startsWith('evt-'));
        assert.strictEqual(
          verifyN8nWebhookSignature({
            secret,
            timestampSeconds: ts,
            rawBody: req.rawBody,
            signatureHeader: sig,
          }),
          true,
          'HMAC-SHA256 signature must verify cleanly',
        );
      }

      assert.strictEqual(audits.length, 2, 'Structured audit log must record both deliveries');
      assert(audits.every((a) => a.deliveryStatus === 'DELIVERED' && a.statusCode === 200));

      await router.close();
    } finally {
      await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    }
    console.log('✓ 2. Signed HMAC-SHA256 n8n webhook delivery verified for SALE_ADD & BILL_PARSED');
  }

  // 3. Retries 3 times on transient HTTP failures and dead-letters on final failure
  {
    let attempts = 0;
    const webhookServer = http.createServer((_req, res) => {
      attempts += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'n8n temporarily unavailable' }));
    });

    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
    const { port } = webhookServer.address() as AddressInfo;

    try {
      const store = new EventStore();
      const router = new EventRouter(store, 'memory', { attempts: 3, backoffDelayMs: 15 });
      const audits: N8nWebhookAuditRecord[] = [];
      const dispatcher = new N8nWebhookDispatcher({
        baseUrl: `http://127.0.0.1:${port}/webhook`,
        webhookSecret: 'retry-secret',
        nodeEnv: 'test',
        auditSink: (record) => {
          audits.push(record);
        },
      });

      router.getQueue(N8N_DISPATCHER_QUEUE_NAME)!.process(async (job) => {
        await dispatcher.process(job);
      });

      await router.route({
        id: 'evt-sale-retry',
        type: EventType.SALE_ADD,
        source: EventSource.APP,
        payload: { amount: 999 },
      });

      await delay(200);
      assert.strictEqual(attempts, 3, 'Dispatcher must retry 3 times on transient HTTP 503');
      assert.strictEqual(audits.length, 3, 'Each failed attempt must emit a structured audit log');
      assert(audits.every((a) => a.deliveryStatus === 'FAILED' && a.statusCode === 503));

      const dlq = router.getQueue(DEAD_LETTER_QUEUE_NAME) as InMemoryQueue;
      assert.strictEqual(dlq.getJobs().length, 1, 'Exhausted n8n job must route to dead_letter');
      assert.strictEqual(
        dlq.getJobs()[0].data.metadata?.deadLetter?.originalQueue,
        N8N_DISPATCHER_QUEUE_NAME,
      );

      await router.close();
    } finally {
      await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    }
    console.log('✓ 3. 3x exponential-backoff retries and dead-letter routing verified');
  }

  // 4. Mounted BaazarSync routes return 503 when BAAZARSYNC_API_URL is unset
  {
    const app = express();
    app.use(express.json());
    const result = mountBaazarSyncAndSyncRoutes(app, {} as any, {
      BAAZARSYNC_API_URL: '',
      NODE_ENV: 'test',
    });
    assert.strictEqual(result.configured, false);

    await withExpressServer(app, async (baseUrl) => {
      const healthRes = await axios.get(`${baseUrl}/api/baazarsync/health`, {
        validateStatus: () => true,
      });
      assert.strictEqual(healthRes.status, 503);
      assert.strictEqual(healthRes.data.code, 'BAAZARSYNC_NOT_CONFIGURED');

      const syncRes = await axios.post(
        `${baseUrl}/api/sync/run`,
        { limit: 10 },
        { validateStatus: () => true },
      );
      assert.strictEqual(syncRes.status, 503);
      assert.strictEqual(syncRes.data.code, 'BAAZARSYNC_NOT_CONFIGURED');
    });
    console.log('✓ 4. Unconfigured BaazarSync & sync routes return HTTP 503');
  }

  // 5. Mounted BaazarSync routes respond 200 when BAAZARSYNC_API_URL is configured
  {
    const fakeBaazarSync = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'healthy', service: 'baazarsync' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => fakeBaazarSync.listen(0, '127.0.0.1', resolve));
    const { port } = fakeBaazarSync.address() as AddressInfo;

    try {
      const app = express();
      app.use(express.json());
      const result = mountBaazarSyncAndSyncRoutes(app, {} as any, {
        BAAZARSYNC_API_URL: `http://127.0.0.1:${port}`,
        NODE_ENV: 'test',
      });
      assert.strictEqual(result.configured, true);

      await withExpressServer(app, async (baseUrl) => {
        const healthRes = await axios.get(`${baseUrl}/api/baazarsync/health`);
        assert.strictEqual(healthRes.status, 200);
        assert.strictEqual(healthRes.data.ok, true);
        assert.strictEqual(healthRes.data.data.status, 'healthy');
      });
    } finally {
      await new Promise<void>((resolve) => fakeBaazarSync.close(() => resolve()));
    }
    console.log('✓ 5. Configured BaazarSync health route responds with live upstream status');
  }

  console.log('\n🎉 ALL N8N WEBHOOK DISPATCHER & BAAZARSYNC ROUTE TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
