import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { BaseEvent, EventStatus } from './types';

export class EventStore {
  private prisma?: PrismaClient;
  private memoryEvents: Map<string, BaseEvent> = new Map();

  constructor(prisma?: PrismaClient) {
    if (process.env.NODE_ENV === 'production') {
      if (process.env.DB_MODE === 'memory') {
        throw new Error('EventStore: DB_MODE=memory is not allowed in production');
      }
      if (!prisma) {
        throw new Error('EventStore: PrismaClient (DATABASE_URL) is required in production');
      }
    }
    this.prisma = prisma;
  }

  private isMemoryMode(): boolean {
    if (process.env.DB_MODE === 'memory') {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('EventStore: DB_MODE=memory is not allowed in production');
      }
      return true;
    }
    return false;
  }

  private requirePrisma(): PrismaClient {
    if (!this.prisma) {
      throw new Error('EventStore: PrismaClient is required when DB_MODE is not "memory"');
    }
    return this.prisma;
  }

  async save(event: BaseEvent): Promise<BaseEvent> {
    if (this.isMemoryMode()) {
      const id = event.id || crypto.randomUUID();
      const memoryEvent: BaseEvent = {
        ...event,
        id,
        createdAt: new Date(),
        status: event.status || EventStatus.PENDING,
      };
      this.memoryEvents.set(id, memoryEvent);
      return memoryEvent;
    }

    const prisma = this.requirePrisma();
    const saved = await prisma.event.create({
      data: {
        ...(event.id ? { id: event.id } : {}),
        type: event.type,
        source: event.source,
        payload: event.payload,
        metadata: event.metadata || {},
        status: event.status || EventStatus.PENDING,
      },
    });

    return {
      id: saved.id,
      type: saved.type as any,
      source: saved.source as any,
      payload: saved.payload as any,
      metadata: saved.metadata as any,
      status: saved.status as any,
      createdAt: saved.createdAt,
    };
  }

  async updateStatus(eventId: string, status: EventStatus): Promise<void> {
    if (this.isMemoryMode()) {
      const evt = this.memoryEvents.get(eventId);
      if (evt) {
        evt.status = status;
      }
      return;
    }

    const prisma = this.requirePrisma();
    await prisma.event.update({
      where: { id: eventId },
      data: { status },
    });
  }

  async markFailed(eventId: string, errorMessage: string): Promise<void> {
    const failedAt = new Date().toISOString();

    if (this.isMemoryMode()) {
      const evt = this.memoryEvents.get(eventId);
      if (evt) {
        evt.status = EventStatus.FAILED;
        evt.metadata = {
          ...(evt.metadata || {}),
          error: errorMessage,
          failedAt,
        };
      }
      return;
    }

    const prisma = this.requirePrisma();
    const existing = await prisma.event.findUnique({
      where: { id: eventId },
      select: { metadata: true },
    });
    const existingMetadata =
      existing?.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
        ? (existing.metadata as Record<string, any>)
        : {};

    await prisma.event.update({
      where: { id: eventId },
      data: {
        status: EventStatus.FAILED,
        metadata: {
          ...existingMetadata,
          error: errorMessage,
          failedAt,
        },
      },
    });
  }

  async getById(eventId: string): Promise<BaseEvent | null> {
    if (this.isMemoryMode()) {
      return this.memoryEvents.get(eventId) || null;
    }

    const prisma = this.requirePrisma();
    const event = await prisma.event.findUnique({
      where: { id: eventId },
    });

    if (!event) return null;

    return {
      id: event.id,
      type: event.type as any,
      source: event.source as any,
      payload: event.payload as any,
      metadata: event.metadata as any,
      status: event.status as any,
      createdAt: event.createdAt,
    };
  }

  async getByType(type: string, limit: number = 100): Promise<BaseEvent[]> {
    if (this.isMemoryMode()) {
      return Array.from(this.memoryEvents.values())
        .filter(e => e.type === type)
        .slice(0, limit);
    }

    const prisma = this.requirePrisma();
    const events = await prisma.event.findMany({
      where: { type },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return events.map(event => ({
      id: event.id,
      type: event.type as any,
      source: event.source as any,
      payload: event.payload as any,
      metadata: event.metadata as any,
      status: event.status as any,
      createdAt: event.createdAt,
    }));
  }
}