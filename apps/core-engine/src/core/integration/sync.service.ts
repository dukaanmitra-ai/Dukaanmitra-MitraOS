import { PrismaClient } from '@prisma/client';
import { BaazarSyncClient } from './baazarsync.client';

export interface SyncActorContext {
  uid: string;
  role: string;
}

export class SyncService {
  constructor(private readonly prisma: PrismaClient, private readonly baazarSync: BaazarSyncClient) {}

  async syncRecentData(limit = 100, storeId?: string, actor?: SyncActorContext) {
    const errors: string[] = [];
    let customers = 0, sales = 0, events = 0;

    const saleWhere = storeId ? { storeId } : undefined;
    const customerWhere = storeId ? { sales: { some: { storeId } } } : undefined;
    const eventWhere = storeId
      ? {
          payload: {
            path: ['storeId'],
            equals: storeId,
          },
        }
      : undefined;

    const [customerRows, saleRows, eventRows] = await Promise.all([
      this.prisma.customer.findMany({ where: customerWhere as any, orderBy: { updatedAt: 'desc' }, take: limit }),
      this.prisma.sale.findMany({ where: saleWhere, orderBy: { createdAt: 'desc' }, take: limit }),
      this.prisma.event.findMany({ where: eventWhere as any, orderBy: { createdAt: 'desc' }, take: limit }),
    ]);

    for (const c of customerRows) {
      try {
        await this.baazarSync.syncCustomer({
          id: c.id, phone: c.phone, name: c.name, totalSales: c.totalSales, totalOrders: c.totalOrders,
          lastOrderAt: c.lastOrderAt?.toISOString() ?? null, preferredMode: c.preferredMode,
          averageOrderValue: c.averageOrderValue,
        });
        customers++;
      } catch (e) {
        errors.push(`customer:${c.id}: ${e instanceof Error ? e.message : 'unknown'}`);
      }
    }

    for (const s of saleRows) {
      try {
        await this.baazarSync.syncSale({
          id: s.id, customerId: s.customerId, amount: s.amount, mode: s.mode, source: s.source,
          confidence: s.confidence, eventId: s.eventId, createdAt: s.createdAt.toISOString(),
        });
        sales++;
      } catch (e) {
        errors.push(`sale:${s.id}: ${e instanceof Error ? e.message : 'unknown'}`);
      }
    }

    for (const e of eventRows) {
      try {
        await this.baazarSync.publishEvent({
          id: e.id, type: e.type, source: e.source,
          payload: e.payload as Record<string, unknown>,
          metadata: (e.metadata as Record<string, unknown> | null) ?? undefined,
        });
        events++;
      } catch (err) {
        errors.push(`event:${e.id}: ${err instanceof Error ? err.message : 'unknown'}`);
      }
    }

    const auditEntry = {
      action: 'core_engine.sync.run',
      storeId: storeId ?? null,
      actorId: actor?.uid ?? 'system',
      actorRole: actor?.role ?? 'system',
      limit,
      customers,
      sales,
      events,
      errorCount: errors.length,
      timestamp: new Date().toISOString(),
    };

    try {
      if (this.prisma.event && typeof this.prisma.event.create === 'function') {
        await this.prisma.event.create({
          data: {
            type: 'AUDIT_SYNC_RUN',
            source: 'SYSTEM',
            payload: auditEntry as any,
            metadata: {
              audit: true,
              storeId: storeId ?? null,
              actorId: actor?.uid ?? 'system',
              actorRole: actor?.role ?? 'system',
            } as any,
            status: errors.length ? 'FAILED' : 'COMPLETED',
          },
        });
      }
    } catch {
      // Do not fail sync response if audit persistence is unavailable in mock/offline mode
    }

    return { customers, sales, events, errors, audit: auditEntry };
  }
}
