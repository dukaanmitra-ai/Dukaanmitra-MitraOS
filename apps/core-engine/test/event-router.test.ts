import assert from 'assert';
import { EventEmitter } from 'events';
import { EventRouter, InMemoryQueue, DEAD_LETTER_QUEUE_NAME } from '../src/core/events/event-router';
import { EventStore } from '../src/core/events/event-store';
import { BaseEvent, EventSource, EventStatus, EventType } from '../src/core/events/types';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }

  try {
    await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  }
}

async function runTests() {
  console.log('🧪 Starting EventRouter & EventStore Hardening Test Suite...\n');

  // 1. Pause, buffer, and resume controls on InMemoryQueue and EventRouter
  await withEnv({ NODE_ENV: 'test', DB_MODE: 'memory', QUEUE_MODE: 'memory' }, async () => {
    const store = new EventStore();
    const router = new EventRouter(store, 'memory', { attempts: 2, backoffDelayMs: 5 });

    const processed: string[] = [];
    const queue = router.getQueue('bill_parser')!;
    assert(queue, 'bill_parser queue must exist');

    queue.process(async (job) => {
      processed.push(String(job.id));
    });

    assert.strictEqual(await router.isPaused(), false, 'Router should start unpaused');
    assert.strictEqual(await router.isPaused('bill_parser'), false, 'Queue should start unpaused');

    await router.pause('bill_parser');
    assert.strictEqual(await router.isPaused('bill_parser'), true, 'Queue should be paused');
    assert.strictEqual(await router.isPaused(), false, 'Router-wide isPaused should be false when only one queue is paused');

    await router.route({
      id: 'evt-paused-1',
      type: EventType.WHATSAPP_MESSAGE_RECEIVED,
      source: EventSource.WHATSAPP,
      payload: { phone: '+919876543210', message: 'Sale 100', message_id: 'm1' },
    });

    await delay(30);
    assert.strictEqual(processed.length, 0, 'Jobs must buffer while queue is paused');

    await router.resume('bill_parser');
    assert.strictEqual(await router.isPaused('bill_parser'), false, 'Queue should be unpaused after resume');

    await delay(30);
    assert.deepStrictEqual(processed, ['evt-paused-1'], 'Buffered jobs must flush after resume');

    // Router-wide pause/resume
    await router.pause();
    assert.strictEqual(await router.isPaused(), true, 'Router-wide pause must pause all agent queues');
    await router.resume();
    assert.strictEqual(await router.isPaused(), false, 'Router-wide resume must resume all agent queues');

    await router.close();
    console.log('✓ 1. Pause, buffering, and resume controls verified');
  });

  // 2. Exponential backoff retries (succeeds before exhausting attempts)
  await withEnv({ NODE_ENV: 'test', DB_MODE: 'memory', QUEUE_MODE: 'memory' }, async () => {
    const store = new EventStore();
    const router = new EventRouter(store, 'memory', { attempts: 3, backoffDelayMs: 25 });
    const queue = router.getQueue('bill_parser')!;
    const timestamps: number[] = [];

    queue.process(async () => {
      timestamps.push(Date.now());
      if (timestamps.length < 3) {
        throw new Error(`Transient failure #${timestamps.length}`);
      }
    });

    await router.route({
      id: 'evt-retry-ok',
      type: EventType.WHATSAPP_MESSAGE_RECEIVED,
      source: EventSource.WHATSAPP,
      payload: { phone: '+919876543210', message: 'Sale 200', message_id: 'm2' },
    });

    await delay(200);
    assert.strictEqual(timestamps.length, 3, 'Handler should be attempted 3 times');
    const firstGap = timestamps[1] - timestamps[0];
    const secondGap = timestamps[2] - timestamps[1];
    assert(firstGap >= 15, `First retry delay should be ~25ms (got ${firstGap}ms)`);
    assert(secondGap >= 35, `Second retry delay should be ~50ms exponential backoff (got ${secondGap}ms)`);

    const dlq = router.getQueue(DEAD_LETTER_QUEUE_NAME) as InMemoryQueue;
    assert.strictEqual(dlq.getJobs().length, 0, 'Succeeded job must not be routed to dead_letter');

    const stored = await store.getById('evt-retry-ok');
    assert.strictEqual(stored?.status, EventStatus.PROCESSING, 'Succeeded job must not be marked FAILED');

    await router.close();
    console.log('✓ 2. Exponential backoff retries verified');
  });

  // 3. Final failure routes to dead_letter (retained for inspection) and calls eventStore.markFailed()
  await withEnv({ NODE_ENV: 'test', DB_MODE: 'memory', QUEUE_MODE: 'memory' }, async () => {
    const store = new EventStore();
    const router = new EventRouter(store, 'memory', { attempts: 3, backoffDelayMs: 10 });
    const queue = router.getQueue('bill_parser')!;
    let attempts = 0;

    queue.process(async () => {
      attempts += 1;
      throw new Error('Permanent parse error');
    });

    await router.route({
      id: 'evt-fail-1',
      type: EventType.WHATSAPP_MESSAGE_RECEIVED,
      source: EventSource.WHATSAPP,
      payload: { phone: '+919876543210', message: 'broken', message_id: 'm3' },
      metadata: { origin: 'webhook' },
    });

    await delay(120);
    assert.strictEqual(attempts, 3, 'Should exhaust all 3 attempts');

    const failedEvent = await store.getById('evt-fail-1');
    assert(failedEvent, 'Event must still exist in EventStore');
    assert.strictEqual(failedEvent.status, EventStatus.FAILED, 'Event status must be FAILED after final failure');
    assert.strictEqual(failedEvent.metadata?.error, 'Permanent parse error', 'Failure error message must be stored');
    assert(failedEvent.metadata?.failedAt, 'failedAt timestamp must be stored');
    assert.strictEqual(failedEvent.metadata?.origin, 'webhook', 'Existing metadata must be preserved');

    const dlq = router.getQueue(DEAD_LETTER_QUEUE_NAME) as InMemoryQueue;
    const dlqJobs = dlq.getJobs();
    assert.strictEqual(dlqJobs.length, 1, 'Failed job must be retained in dead_letter queue');
    assert.strictEqual(dlqJobs[0].data.id, 'evt-fail-1');
    assert.strictEqual(dlqJobs[0].data.metadata?.deadLetter?.originalQueue, 'bill_parser');
    assert.strictEqual(dlqJobs[0].data.metadata?.deadLetter?.attemptsMade, 3);
    assert.strictEqual(dlqJobs[0].data.metadata?.deadLetter?.error, 'Permanent parse error');

    await router.close();
    console.log('✓ 3. Dead-letter routing and EventStore.markFailed() verified');
  });

  // 4. Bull backend wiring: logs error/failed events, routes final failures to DLQ + markFailed, no silent fallback
  await withEnv({ NODE_ENV: 'production', DB_MODE: undefined, QUEUE_MODE: undefined }, async () => {
    const failedCalls: Array<{ id: string; error: string }> = [];
    const mockPrisma: any = {
      event: {
        findUnique: async () => ({ metadata: { traceId: 't-1' } }),
        update: async ({ where, data }: any) => {
          failedCalls.push({ id: where.id, error: data.metadata?.error });
          return data;
        },
      },
    };
    const store = new EventStore(mockPrisma);

    const fakeQueues = new Map<string, any>();
    const dlqAdded: any[] = [];

    const router = new EventRouter(store, 'redis://localhost:6379', {
      attempts: 3,
      backoffDelayMs: 500,
      queueFactory: (name) => {
        const emitter = new EventEmitter() as any;
        emitter.name = name;
        emitter.add = async (data: BaseEvent, opts?: any) => {
          if (name === DEAD_LETTER_QUEUE_NAME) {
            dlqAdded.push({ data, opts });
          }
          return { id: opts?.jobId, data };
        };
        emitter.process = () => {};
        emitter.pause = async () => {};
        emitter.resume = async () => {};
        emitter.isPaused = async () => false;
        emitter.close = async () => {};
        fakeQueues.set(name, emitter);
        return emitter;
      },
    });

    const originalConsoleError = console.error;
    const errorLogs: string[] = [];
    console.error = (...args: any[]) => {
      errorLogs.push(args.map(String).join(' '));
    };

    try {
      const billQueue = fakeQueues.get('bill_parser');
      billQueue.emit('error', new Error('ECONNREFUSED'));
      assert(
        errorLogs.some((line) => line.includes('Bull queue error') && line.includes('ECONNREFUSED')),
        'Bull error events must be logged',
      );

      // Intermediate failure (attempt 1 of 3) should NOT trigger DLQ or markFailed
      billQueue.emit(
        'failed',
        { id: 'evt-bull-1', attemptsMade: 1, opts: { attempts: 3 }, data: { id: 'evt-bull-1', type: EventType.SALE_ADD, source: EventSource.APP, payload: {} } },
        new Error('Temporary Redis blip'),
      );
      await delay(20);
      assert.strictEqual(failedCalls.length, 0, 'Intermediate Bull failure must not call markFailed');
      assert.strictEqual(dlqAdded.length, 0, 'Intermediate Bull failure must not enqueue to dead_letter');

      // Final failure (attempt 3 of 3) MUST trigger markFailed and dead_letter
      billQueue.emit(
        'failed',
        { id: 'evt-bull-1', attemptsMade: 3, opts: { attempts: 3 }, data: { id: 'evt-bull-1', type: EventType.SALE_ADD, source: EventSource.APP, payload: {} } },
        new Error('Unrecoverable handler crash'),
      );
      await delay(20);
      assert.strictEqual(failedCalls.length, 1, 'Final Bull failure must call eventStore.markFailed');
      assert.strictEqual(failedCalls[0].id, 'evt-bull-1');
      assert.strictEqual(failedCalls[0].error, 'Unrecoverable handler crash');
      assert.strictEqual(dlqAdded.length, 1, 'Final Bull failure must enqueue to dead_letter');
      assert.strictEqual(dlqAdded[0].data.metadata?.deadLetter?.originalQueue, 'bill_parser');
    } finally {
      console.error = originalConsoleError;
    }

    await router.close();

    // Verify Bull initialization errors are NOT silently swallowed into InMemoryQueue
    assert.throws(
      () =>
        new EventRouter(store, 'redis://invalid:6379', {
          queueFactory: () => {
            throw new Error('Redis init boom');
          },
        }),
      /Redis init boom/,
      'Bull initialization errors must propagate instead of silently falling back to InMemoryQueue',
    );

    console.log('✓ 4. Bull error/failed logging, DLQ/markFailed wiring, and no silent fallback verified');
  });

  // 5. Fail-fast production checks and Prisma error propagation
  await withEnv({ NODE_ENV: 'production', DB_MODE: undefined, QUEUE_MODE: undefined }, async () => {
    const dummyPrisma: any = {
      event: {
        create: async () => {
          throw new Error('DB connection lost');
        },
        update: async () => {
          throw new Error('DB update failed');
        },
      },
    };
    const store = new EventStore(dummyPrisma);

    assert.throws(
      () => new EventRouter(store, ''),
      /REDIS_URL/,
      'EventRouter must throw in production when REDIS_URL is empty',
    );
    assert.throws(
      () => new EventRouter(store, 'memory'),
      /REDIS_URL/,
      'EventRouter must throw in production when REDIS_URL is "memory"',
    );

    await assert.rejects(
      () =>
        store.save({
          type: EventType.SALE_ADD,
          source: EventSource.APP,
          payload: { amount: 100, mode: 'CASH' },
        }),
      /DB connection lost/,
      'EventStore.save() must propagate Prisma errors instead of falling back to memory',
    );

    await assert.rejects(
      () => store.updateStatus('evt-1', EventStatus.PROCESSING),
      /DB update failed/,
      'EventStore.updateStatus() must propagate Prisma errors instead of falling back to memory',
    );
  });

  await withEnv({ NODE_ENV: 'production', DB_MODE: 'memory' }, async () => {
    assert.throws(
      () => new EventStore(),
      /DB_MODE=memory is not allowed in production/,
      'EventStore must reject DB_MODE=memory in production',
    );
  });
  console.log('✓ 5. Production fail-fast checks and Prisma error propagation verified');

  // 6. UUID idempotency keys (preserve caller-supplied event.id, generate UUID when absent)
  await withEnv({ NODE_ENV: 'test', DB_MODE: 'memory', QUEUE_MODE: 'memory' }, async () => {
    const store = new EventStore();
    const router = new EventRouter(store, 'memory', { attempts: 1, backoffDelayMs: 5 });

    const savedWithAutoId = await store.save({
      type: EventType.SALE_ADD,
      source: EventSource.APP,
      payload: { amount: 50, mode: 'UPI' },
    });
    assert(savedWithAutoId.id && UUID_REGEX.test(savedWithAutoId.id), `EventStore must generate UUID, got ${savedWithAutoId.id}`);

    const queue = new InMemoryQueue('uuid_test');
    const autoJob = await queue.add({
      type: EventType.SALE_ADD,
      source: EventSource.APP,
      payload: { amount: 50, mode: 'UPI' },
    });
    assert(UUID_REGEX.test(autoJob.id), `InMemoryQueue must generate UUID jobId, got ${autoJob.id}`);

    const explicitJob = await queue.add(
      {
        id: 'caller-id-123',
        type: EventType.SALE_ADD,
        source: EventSource.APP,
        payload: { amount: 50, mode: 'UPI' },
      },
      { jobId: 'caller-id-123' },
    );
    assert.strictEqual(explicitJob.id, 'caller-id-123', 'Caller-supplied jobId must be preserved');

    const observedJobIds: string[] = [];
    router.getQueue('customer_intelligence')!.process(async (job) => {
      observedJobIds.push(String(job.id));
    });

    await router.enqueue('customer_intelligence', {
      id: 'idempotent-evt-42',
      type: EventType.SALE_ADD,
      source: EventSource.APP,
      payload: { amount: 75, mode: 'CASH' },
    });
    await router.enqueue('customer_intelligence', {
      type: EventType.SALE_ADD,
      source: EventSource.APP,
      payload: { amount: 80, mode: 'CASH' },
    });

    await delay(30);
    assert.strictEqual(observedJobIds[0], 'idempotent-evt-42', 'EventRouter.enqueue must preserve event.id as jobId');
    assert(UUID_REGEX.test(observedJobIds[1]), `EventRouter.enqueue must fall back to UUID, got ${observedJobIds[1]}`);

    await queue.close();
    await router.close();
    console.log('✓ 6. UUID idempotency keys verified');
  });

  // 7. Graceful shutdown draining on eventRouter.close()
  await withEnv({ NODE_ENV: 'test', DB_MODE: 'memory', QUEUE_MODE: 'memory' }, async () => {
    const store = new EventStore();
    const router = new EventRouter(store, 'memory', { attempts: 1, backoffDelayMs: 5 });
    let handlerCompleted = false;

    router.getQueue('bill_parser')!.process(async () => {
      await delay(60);
      handlerCompleted = true;
    });

    await router.route({
      id: 'evt-drain-1',
      type: EventType.WHATSAPP_MESSAGE_RECEIVED,
      source: EventSource.WHATSAPP,
      payload: { phone: '+919876543210', message: 'Sale 500', message_id: 'm4' },
    });

    // Immediately call close() before the 60ms handler finishes
    await router.close();
    assert.strictEqual(handlerCompleted, true, 'eventRouter.close() must drain in-flight jobs before resolving');
    console.log('✓ 7. Graceful shutdown draining verified');
  });

  console.log('\n🎉 ALL EVENT ROUTER & EVENT STORE HARDENING TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ EventRouter test suite failed:', err);
  process.exit(1);
});
