import crypto from 'crypto';
import Queue from 'bull';
import { BaseEvent, EventType, EventStatus } from './types';
import { EventStore } from './event-store';

export const DEAD_LETTER_QUEUE_NAME = 'dead_letter';
export const N8N_DISPATCHER_QUEUE_NAME = 'n8n_dispatcher';
const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_BACKOFF_DELAY_MS = 2000;

export interface IQueue {
  name?: string;
  process(handler: (job: Queue.Job<BaseEvent>) => Promise<void>): void;
  add(data: BaseEvent, opts?: { jobId?: string }): Promise<any>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  isPaused(): Promise<boolean>;
  close(): Promise<void>;
}

export interface InMemoryJob {
  id: string;
  data: BaseEvent;
  attemptsMade?: number;
}

export interface InMemoryQueueOptions {
  attempts?: number;
  backoffDelayMs?: number;
  retainJobs?: boolean;
  onFinalFailure?: (job: InMemoryJob, error: unknown, attemptsMade: number) => Promise<void>;
}

export interface EventRouterOptions {
  attempts?: number;
  backoffDelayMs?: number;
  queueFactory?: (name: string, redisUrl: string, opts: Queue.QueueOptions) => Queue.Queue<BaseEvent>;
}

export class InMemoryQueue implements IQueue {
  private handlers: Array<(job: Queue.Job<BaseEvent>) => Promise<void>> = [];
  private paused = false;
  private closed = false;
  private pendingJobs: InMemoryJob[] = [];
  private retainedJobs: InMemoryJob[] = [];
  private inFlight: Set<Promise<void>> = new Set();
  private cancelRetryCallbacks: Set<() => void> = new Set();
  private attempts: number;
  private backoffDelayMs: number;
  private retainJobs: boolean;
  private onFinalFailure?: (job: InMemoryJob, error: unknown, attemptsMade: number) => Promise<void>;

  constructor(public name: string, options: InMemoryQueueOptions = {}) {
    this.attempts = Math.max(1, options.attempts ?? DEFAULT_RETRY_ATTEMPTS);
    this.backoffDelayMs = Math.max(0, options.backoffDelayMs ?? DEFAULT_BACKOFF_DELAY_MS);
    this.retainJobs = options.retainJobs ?? false;
    this.onFinalFailure = options.onFinalFailure;
  }

  process(handler: (job: Queue.Job<BaseEvent>) => Promise<void>): void {
    this.handlers.push(handler);
  }

  async add(data: BaseEvent, opts?: { jobId?: string }): Promise<InMemoryJob> {
    if (this.closed) {
      throw new Error(`Queue ${this.name} is closed`);
    }

    const job: InMemoryJob = {
      id: opts?.jobId || crypto.randomUUID(),
      data,
    };

    if (this.retainJobs) {
      this.retainedJobs.push(job);
    }

    if (this.paused) {
      this.pendingJobs.push(job);
      return job;
    }

    this.scheduleJob(job);
    return job;
  }

  async pause(): Promise<void> {
    this.paused = true;
  }

  async resume(): Promise<void> {
    if (!this.paused) {
      return;
    }
    this.paused = false;
    const queued = this.pendingJobs.splice(0, this.pendingJobs.length);
    for (const job of queued) {
      if (!this.closed) {
        this.scheduleJob(job);
      }
    }
  }

  async isPaused(): Promise<boolean> {
    return this.paused;
  }

  getJobs(): InMemoryJob[] {
    return [...this.retainedJobs];
  }

  private sleepWithCancel(ms: number): Promise<boolean> {
    if (ms <= 0) {
      return Promise.resolve(!this.closed);
    }

    return new Promise<boolean>((resolve) => {
      const cancel = () => {
        clearTimeout(timer);
        this.cancelRetryCallbacks.delete(cancel);
        resolve(false);
      };

      const timer = setTimeout(() => {
        this.cancelRetryCallbacks.delete(cancel);
        resolve(!this.closed);
      }, ms);

      this.cancelRetryCallbacks.add(cancel);
    });
  }

  private scheduleJob(job: InMemoryJob): void {
    const execution = new Promise<void>((resolve) => {
      setImmediate(async () => {
        try {
          await this.executeWithRetries(job);
        } finally {
          resolve();
        }
      });
    });

    this.inFlight.add(execution);
    execution.finally(() => {
      this.inFlight.delete(execution);
    });
  }

  private async executeWithRetries(job: InMemoryJob): Promise<void> {
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      try {
        const jobWithAttempt = { ...job, attemptsMade: attempt - 1 };
        for (const handler of this.handlers) {
          await handler(jobWithAttempt as unknown as Queue.Job<BaseEvent>);
        }
        return;
      } catch (err) {
        console.error(
          `[InMemoryQueue:${this.name}] Handler error for job ${job.id} (attempt ${attempt}/${this.attempts}):`,
          err,
        );

        if (attempt < this.attempts) {
          if (this.closed) {
            return;
          }
          const delayMs = this.backoffDelayMs * Math.pow(2, attempt - 1);
          const shouldContinue = await this.sleepWithCancel(delayMs);
          if (!shouldContinue) {
            return;
          }
        } else if (this.onFinalFailure) {
          try {
            await this.onFinalFailure(job, err, attempt);
          } catch (dlqErr) {
            console.error(`[InMemoryQueue:${this.name}] Final failure hook error for job ${job.id}:`, dlqErr);
          }
        }
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const cancel of Array.from(this.cancelRetryCallbacks)) {
      cancel();
    }
    this.cancelRetryCallbacks.clear();

    if (this.inFlight.size > 0) {
      await Promise.allSettled(Array.from(this.inFlight));
    }

    this.pendingJobs = [];
    this.handlers = [];
  }
}

export class EventRouter {
  private queues: Map<string, IQueue>;
  private eventStore: EventStore;
  private redisUrl: string;
  private attempts: number;
  private backoffDelayMs: number;
  private queueFactory: (name: string, redisUrl: string, opts: Queue.QueueOptions) => Queue.Queue<BaseEvent>;

  constructor(eventStore: EventStore, redisUrl: string, options: EventRouterOptions = {}) {
    this.eventStore = eventStore;
    this.redisUrl = redisUrl;
    this.attempts = Math.max(1, options.attempts ?? DEFAULT_RETRY_ATTEMPTS);
    this.backoffDelayMs = Math.max(0, options.backoffDelayMs ?? DEFAULT_BACKOFF_DELAY_MS);
    this.queueFactory =
      options.queueFactory ??
      ((name, url, opts) => new Queue<BaseEvent>(name, url, opts));
    this.queues = new Map();
    this.initializeQueues();
  }

  private initializeQueues() {
    const agentQueueNames = [
      'bill_parser',
      'customer_intelligence',
      'reply_generator',
      'whatsapp_sender',
      // Multi-modal capture agents (voice / photo / OCR / detection)
      'voice_agent',
      'ocr_agent',
      'vision_agent',
      // Business management agents
      'inventory_agent',
      'onboarding_agent',
      'knowledge_agent',
      // Outbound automation webhook dispatcher
      N8N_DISPATCHER_QUEUE_NAME,
    ];

    const isProduction = process.env.NODE_ENV === 'production';
    const isMemoryRequested =
      !this.redisUrl || this.redisUrl === 'memory' || process.env.QUEUE_MODE === 'memory';

    if (isProduction && isMemoryRequested) {
      throw new Error(
        'EventRouter: REDIS_URL must be configured to a valid Redis URL in production (in-memory queue is not allowed)',
      );
    }

    const useMemory = isMemoryRequested;
    const allQueueNames = [...agentQueueNames, DEAD_LETTER_QUEUE_NAME];

    for (const name of allQueueNames) {
      const isDeadLetter = name === DEAD_LETTER_QUEUE_NAME;

      if (useMemory) {
        this.queues.set(
          name,
          new InMemoryQueue(name, {
            attempts: isDeadLetter ? 1 : this.attempts,
            backoffDelayMs: this.backoffDelayMs,
            retainJobs: isDeadLetter,
            onFinalFailure: isDeadLetter
              ? undefined
              : async (job, error, attemptsMade) => {
                  await this.handleFinalFailure(name, job.data, error, attemptsMade);
                },
          }),
        );
      } else {
        const queueOptions: Queue.QueueOptions = isDeadLetter
          ? {
              defaultJobOptions: {
                attempts: 1,
                removeOnComplete: false,
                removeOnFail: false,
              },
            }
          : {
              defaultJobOptions: {
                attempts: this.attempts,
                backoff: {
                  type: 'exponential',
                  delay: this.backoffDelayMs,
                },
                removeOnComplete: true,
                removeOnFail: false,
              },
            };

        const queue = this.queueFactory(name, this.redisUrl, queueOptions);

        queue.on('error', (err) => {
          console.error(`[EventRouter:${name}] Bull queue error:`, err);
        });

        queue.on('failed', async (job, err) => {
          const maxAttempts = job?.opts?.attempts ?? this.attempts;
          const attemptsMade = job?.attemptsMade ?? maxAttempts;
          console.error(
            `[EventRouter:${name}] Job ${job?.id ?? 'unknown'} failed (attempt ${attemptsMade}/${maxAttempts}):`,
            err,
          );

          if (!isDeadLetter && job && attemptsMade >= maxAttempts) {
            await this.handleFinalFailure(name, job.data, err, attemptsMade);
          }
        });

        this.queues.set(name, queue as unknown as IQueue);
      }
    }
  }

  private async handleFinalFailure(
    sourceQueue: string,
    event: BaseEvent,
    error: unknown,
    attemptsMade: number,
  ): Promise<void> {
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (event?.id) {
      try {
        await this.eventStore.markFailed(event.id, errorMessage);
      } catch (storeErr) {
        console.error(`[EventRouter:${sourceQueue}] Failed to mark event ${event.id} as FAILED:`, storeErr);
      }
    }

    const deadLetterQueue = this.queues.get(DEAD_LETTER_QUEUE_NAME);
    if (deadLetterQueue) {
      const deadLetterEvent: BaseEvent = {
        ...event,
        status: EventStatus.FAILED,
        metadata: {
          ...(event?.metadata || {}),
          deadLetter: {
            originalQueue: sourceQueue,
            error: errorMessage,
            attemptsMade,
            failedAt: new Date().toISOString(),
          },
        },
      };

      try {
        await deadLetterQueue.add(deadLetterEvent, {
          jobId: crypto.randomUUID(),
        });
      } catch (dlqErr) {
        console.error(
          `[EventRouter:${sourceQueue}] Failed to enqueue event ${event?.id ?? 'unknown'} to ${DEAD_LETTER_QUEUE_NAME}:`,
          dlqErr,
        );
      }
    }
  }

  async route(event: BaseEvent): Promise<void> {
    const savedEvent = await this.eventStore.save(event);

    switch (event.type) {
      case EventType.WHATSAPP_MESSAGE_RECEIVED:
        await this.enqueue('bill_parser', savedEvent);
        break;

      case EventType.BILL_PARSED:
        await this.enqueue('customer_intelligence', savedEvent);
        await this.enqueue(N8N_DISPATCHER_QUEUE_NAME, savedEvent);
        break;

      case EventType.CUSTOMER_UPDATED:
        await this.enqueue('reply_generator', savedEvent);
        break;

      case EventType.OUTBOUND_MESSAGE_READY:
        await this.enqueue('whatsapp_sender', savedEvent);
        break;

      case EventType.SALE_ADD:
        await this.enqueue('customer_intelligence', savedEvent);
        await this.enqueue(N8N_DISPATCHER_QUEUE_NAME, savedEvent);
        break;

      // Multi-modal capture channels (voice / photo / OCR / vision)
      case EventType.VOICE_TRANSCRIBED:
        await this.enqueue('bill_parser', savedEvent);
        break;

      case EventType.MEDIA_RECEIVED:
        // media goes to OCR (documents/bills) and vision (shelf/product photos) in parallel
        await this.enqueue('ocr_agent', savedEvent);
        await this.enqueue('vision_agent', savedEvent);
        break;

      case EventType.OCR_COMPLETED:
        await this.enqueue('inventory_agent', savedEvent);
        break;

      case EventType.DETECTION_COMPLETED:
        await this.enqueue('inventory_agent', savedEvent);
        break;

      // Inventory & onboarding workflows
      case EventType.INVENTORY_INTENT:
        await this.enqueue('inventory_agent', savedEvent);
        break;

      case EventType.STOCK_MOVED:
        await this.enqueue('reply_generator', savedEvent);
        await this.enqueue(N8N_DISPATCHER_QUEUE_NAME, savedEvent);
        break;

      case EventType.ONBOARD_START:
        await this.enqueue('onboarding_agent', savedEvent);
        break;

      case EventType.STORE_ONBOARDED:
        await this.enqueue('inventory_agent', savedEvent); // seed template inventory
        await this.enqueue('reply_generator', savedEvent);
        await this.enqueue(N8N_DISPATCHER_QUEUE_NAME, savedEvent);
        break;

      case EventType.KNOWLEDGE_CAPTURED:
        await this.enqueue('knowledge_agent', savedEvent);
        break;

      default:
        console.warn(`No route defined for event type: ${event.type}`);
    }
  }

  async enqueue(queueName: string, event: BaseEvent): Promise<void> {
    const queue = this.queues.get(queueName);
    if (!queue) {
      throw new Error(`Queue ${queueName} not found`);
    }

    const jobId = event.id || crypto.randomUUID();
    await queue.add(event, {
      jobId,
    });

    if (event.id) {
      await this.eventStore.updateStatus(event.id, EventStatus.PROCESSING);
    }
  }

  async pause(queueName?: string): Promise<void> {
    if (queueName) {
      const queue = this.queues.get(queueName);
      if (!queue) {
        throw new Error(`Queue ${queueName} not found`);
      }
      await queue.pause();
      return;
    }

    for (const [name, queue] of this.queues.entries()) {
      if (name !== DEAD_LETTER_QUEUE_NAME) {
        await queue.pause();
      }
    }
  }

  async resume(queueName?: string): Promise<void> {
    if (queueName) {
      const queue = this.queues.get(queueName);
      if (!queue) {
        throw new Error(`Queue ${queueName} not found`);
      }
      await queue.resume();
      return;
    }

    for (const [name, queue] of this.queues.entries()) {
      if (name !== DEAD_LETTER_QUEUE_NAME) {
        await queue.resume();
      }
    }
  }

  async isPaused(queueName?: string): Promise<boolean> {
    if (queueName) {
      const queue = this.queues.get(queueName);
      if (!queue) {
        throw new Error(`Queue ${queueName} not found`);
      }
      return queue.isPaused();
    }

    const agentQueues = Array.from(this.queues.entries())
      .filter(([name]) => name !== DEAD_LETTER_QUEUE_NAME)
      .map(([, queue]) => queue);

    if (agentQueues.length === 0) {
      return false;
    }

    const states = await Promise.all(agentQueues.map((q) => q.isPaused()));
    return states.every(Boolean);
  }

  getQueue(name: string): IQueue | undefined {
    return this.queues.get(name);
  }

  async close(): Promise<void> {
    for (const queue of this.queues.values()) {
      await queue.close();
    }
  }
}