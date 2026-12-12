import express from 'express';
import { PrismaClient } from '@prisma/client';
import dotenv from 'dotenv';
import path from 'path';

import { EventStore } from './core/events/event-store';
import { EventRouter } from './core/events/event-router';
import { BillParserAgent } from './core/agents/bill-parser.agent';
import { CustomerIntelligenceAgent } from './core/agents/customer-intelligence.agent';
import { ReplyGeneratorAgent } from './core/agents/reply-generator.agent';
import { InventoryAgent } from './core/agents/inventory.agent';
import { OnboardingAgent } from './core/agents/onboarding.agent';
import { VoiceAgent } from './core/agents/voice.agent';
import { OcrAgent } from './core/agents/ocr.agent';
import { VisionAgent } from './core/agents/vision.agent';
import { KnowledgeAgent } from './core/agents/knowledge.agent';
import { WhatsAppWebhookHandler } from './channels/whatsapp/webhook.handler';
import { WhatsAppSender } from './channels/whatsapp/sender';
import { createWhatsAppRoutes } from './api/routes/whatsapp.routes';
import { createAppRoutes } from './api/routes/app.routes';
import { createOndcRoutes } from './api/routes/ondc.routes';
import { createBaazarSyncRoutes } from './api/routes/baazarsync.routes';
import { createIntegrationRoutes } from './api/routes/integration.routes';
import { createLoopsRoutes } from './api/routes/loops.routes';
import { BaazarSyncClient } from './core/integration/baazarsync.client';
import { N8nWebhookClient } from './core/integration/n8n-webhook.client';
import { LoopOrchestratorService } from './core/loops/loop-orchestrator.service';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(
  express.json({
    limit: '128kb',
    verify: (req, _res, buf) => {
      (req as { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  }),
);
app.use(express.static(path.join(__dirname, '../public')));

const isProduction = process.env.NODE_ENV === 'production';
if (isProduction) {
  const dbUrl = (process.env.DATABASE_URL || '').trim();
  if (!dbUrl || process.env.DB_MODE === 'memory') {
    throw new Error('DATABASE_URL must be configured to a valid PostgreSQL URL in production');
  }
}
const prisma = new PrismaClient();
const eventStore = new EventStore(prisma);
const redisUrl = process.env.REDIS_URL || (isProduction ? '' : 'memory');
if (isProduction && (!redisUrl || redisUrl === 'memory' || process.env.QUEUE_MODE === 'memory')) {
  throw new Error('REDIS_URL must be configured to a valid Redis URL in production');
}
const eventRouter = new EventRouter(eventStore, redisUrl);

// ─── Agent manager ──────────────────────────────────────────
// All agents are internal in-process workers managed by the core system itself.
// No MCP servers for ordinary business flows — MCP is reserved ONLY for serious
// external integrations (e.g. a payment-gateway bridge) if ever needed.
const billParserAgent = new BillParserAgent(prisma, eventRouter);
const customerIntelligenceAgent = new CustomerIntelligenceAgent(prisma, eventRouter);
const replyGeneratorAgent = new ReplyGeneratorAgent(prisma, eventRouter);
const inventoryAgent = new InventoryAgent(prisma, eventRouter);
const onboardingAgent = new OnboardingAgent(prisma, eventRouter);
const knowledgeAgent = new KnowledgeAgent(prisma, eventRouter);

// Multi-modal providers are injected adapters; null = "not configured yet"
// and each agent degrades gracefully with a clear log line.
const sttProvider = null;        // e.g. new WhisperSttProvider(...)  — voice notes
const ocrProvider = null;        // e.g. new TesseractOcrProvider(...) — bill/invoice photos
const detectorProvider = null;   // e.g. new YoloDetectionProvider(...) — shelf detection/annotation
const voiceAgent = new VoiceAgent(prisma, eventRouter, sttProvider);
const ocrAgent = new OcrAgent(prisma, eventRouter, ocrProvider);
const visionAgent = new VisionAgent(prisma, eventRouter, detectorProvider);

const whatsappSender = new WhatsAppSender(
  prisma,
  eventStore,
  process.env.WHATSAPP_API_URL || 'https://graph.facebook.com/v18.0',
  process.env.WHATSAPP_ACCESS_TOKEN || '',
  process.env.WHATSAPP_PHONE_NUMBER_ID || ''
);

const webhookHandler = new WhatsAppWebhookHandler(
  prisma,
  eventRouter,
  process.env.WHATSAPP_VERIFY_TOKEN || '',
  process.env.WHATSAPP_APP_SECRET || ''
);

const billParserQueue = eventRouter.getQueue('bill_parser');
if (billParserQueue) {
  billParserQueue.process(async (job) => {
    await billParserAgent.process(job);
  });
}

const customerIntelligenceQueue = eventRouter.getQueue('customer_intelligence');
if (customerIntelligenceQueue) {
  customerIntelligenceQueue.process(async (job) => {
    await customerIntelligenceAgent.process(job);
  });
}

const replyGeneratorQueue = eventRouter.getQueue('reply_generator');
if (replyGeneratorQueue) {
  replyGeneratorQueue.process(async (job) => {
    await replyGeneratorAgent.process(job);
  });
}

const whatsappSenderQueue = eventRouter.getQueue('whatsapp_sender');
if (whatsappSenderQueue) {
  whatsappSenderQueue.process(async (job) => {
    await whatsappSender.process(job);
  });
}

const voiceQueue = eventRouter.getQueue('voice_agent');
if (voiceQueue) {
  voiceQueue.process(async (job) => { await voiceAgent.process(job); });
}

const ocrQueue = eventRouter.getQueue('ocr_agent');
if (ocrQueue) {
  // MEDIA_RECEIVED fans out to ocr_agent + vision_agent inside EventRouter;
  // OcrAgent ignores non-image events, VisionAgent likewise.
  ocrQueue.process(async (job) => { await ocrAgent.process(job); });
}

const visionQueue = eventRouter.getQueue('vision_agent');
if (visionQueue) {
  visionQueue.process(async (job) => { await visionAgent.process(job); });
}

const inventoryQueue = eventRouter.getQueue('inventory_agent');
if (inventoryQueue) {
  inventoryQueue.process(async (job) => { await inventoryAgent.process(job); });
}

const onboardingQueue = eventRouter.getQueue('onboarding_agent');
if (onboardingQueue) {
  onboardingQueue.process(async (job) => { await onboardingAgent.process(job); });
}

const knowledgeQueue = eventRouter.getQueue('knowledge_agent');
if (knowledgeQueue) {
  knowledgeQueue.process(async (job) => { await knowledgeAgent.process(job); });
}

const baazarSyncClient = new BaazarSyncClient({
  baseUrl: process.env.BAAZARSYNC_API_URL || 'https://api.bazaarsync.in',
  apiKey: process.env.BAAZARSYNC_API_KEY,
  bearerToken: process.env.BAAZARSYNC_BEARER_TOKEN,
});

const n8nWebhookClient = new N8nWebhookClient({
  signingSecret: process.env.N8N_WEBHOOK_SIGNING_SECRET || '',
  allowedHosts: (process.env.N8N_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean),
});

const loopOrchestrator = new LoopOrchestratorService(
  prisma,
  eventRouter,
  n8nWebhookClient,
);

const loopOrchestratorQueue = eventRouter.getQueue('loop_orchestrator');
if (loopOrchestratorQueue) {
  loopOrchestratorQueue.process(async (job) => {
    await loopOrchestrator.processQueuedJob(job);
  });
}

app.use('/whatsapp', createWhatsAppRoutes(webhookHandler, prisma, eventRouter));
app.use('/api/loops', createLoopsRoutes(loopOrchestrator));
app.use('/api/baazarsync', createBaazarSyncRoutes(baazarSyncClient));
app.use('/api/integrations', createIntegrationRoutes(eventRouter));
app.use('/api', createAppRoutes(eventRouter, prisma));
app.use('/ondc', createOndcRoutes(prisma, eventRouter));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'dukaanmitra-core-engine' });
});

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'dukaanmitra-core-engine' });
});

app.get('/api/info', (req, res) => {
  res.json({
    name: 'DukaanMitra',
    version: '1.0.0',
    description: 'Event-driven AI business manager for every business type — pre-generated editable inventory, multi-modal capture (voice/photo/OCR/detection/annotation), store knowledge base, UPI-simple onboarding. All agents internal; no MCP except serious external integrations.',
  });
});

const server = app.listen(PORT, () => {
  console.log(`🚀 DukaanMitra server running on port ${PORT}`);
  console.log(`📱 Web UI: http://localhost:${PORT}`);
  console.log(`📱 WhatsApp webhook: http://localhost:${PORT}/whatsapp/webhook`);
  console.log(`🔌 API endpoint: http://localhost:${PORT}/api`);
});

const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10_000;

process.on('SIGTERM', () => {
  console.log('Shutting down gracefully...');
  const forceExitTimer = setTimeout(() => {
    console.error(`Graceful shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms; forcing exit.`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  server.close(async () => {
    try {
      let drainTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        eventRouter.close(),
        new Promise<never>((_, reject) => {
          drainTimer = setTimeout(
            () => reject(new Error(`EventRouter close timed out after ${SHUTDOWN_TIMEOUT_MS}ms`)),
            SHUTDOWN_TIMEOUT_MS,
          );
          drainTimer.unref();
        }),
      ]).finally(() => {
        if (drainTimer) clearTimeout(drainTimer);
      });
    } catch (err) {
      console.error('Error while draining EventRouter during shutdown:', err);
    } finally {
      await prisma.$disconnect();
      clearTimeout(forceExitTimer);
      process.exit(0);
    }
  });
});

export { app, eventRouter, prisma };
