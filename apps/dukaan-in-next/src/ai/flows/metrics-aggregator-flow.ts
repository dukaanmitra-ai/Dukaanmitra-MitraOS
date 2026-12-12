
'use server';

import { ai } from '@/ai/genkit';
import { z } from 'zod';
import { adminDb } from '@/lib/firebase-admin';
import { FieldPath, FieldValue, type QueryDocumentSnapshot } from 'firebase-admin/firestore';

const PAGE_SIZE = 500;
const MAX_BATCH_WRITES = 400;

const PLAN_MRR_INR: Record<string, number> = {
  basic: 1999,
  pro: 4999,
};

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'object') {
    const rec = value as { toMillis?: () => number; seconds?: number; _seconds?: number };
    if (typeof rec.toMillis === 'function') {
      const ms = rec.toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof rec.seconds === 'number' && Number.isFinite(rec.seconds)) {
      return rec.seconds * 1000;
    }
    if (typeof rec._seconds === 'number' && Number.isFinite(rec._seconds)) {
      return rec._seconds * 1000;
    }
  }
  return null;
}

/**
 * Platform-wide metrics aggregator & reconciliation flow.
 * Uses cursor pagination over all `shops` documents (no 500-doc cap),
 * transitions expired paid subscriptions past `paid_till`, and writes
 * authoritative PII-free totals to `metrics/global`.
 */
const metricsAggregatorFlow = ai.defineFlow(
  {
    name: 'metricsAggregatorFlow',
    inputSchema: z.void(),
    outputSchema: z.object({
      success: z.boolean(),
      shopsProcessed: z.number(),
      expiredShopsTransitioned: z.number(),
      mrr: z.number(),
    }),
  },
  async () => {
    console.log('[MetricsAggregator] Starting cursor-paginated global platform reconciliation...');

    const now = new Date();
    const nowMs = now.getTime();

    let totalMrr = 0;
    let activeSubscriptions = 0;
    let activeTrials = 0;
    let churnedShops = 0;
    let totalShops = 0;
    let expiredShopsTransitioned = 0;

    let lastDoc: QueryDocumentSnapshot | null = null;
    let pendingBatch = adminDb.batch();
    let pendingBatchOps = 0;

    const flushBatch = async () => {
      if (pendingBatchOps > 0) {
        await pendingBatch.commit();
        pendingBatch = adminDb.batch();
        pendingBatchOps = 0;
      }
    };

    while (true) {
      let query = adminDb
        .collection('shops')
        .orderBy(FieldPath.documentId())
        .limit(PAGE_SIZE);

      if (lastDoc) {
        query = query.startAfter(lastDoc);
      }

      const shopsSnapshot = await query.get();
      if (shopsSnapshot.empty) {
        break;
      }

      for (const docSnap of shopsSnapshot.docs) {
        totalShops += 1;
        const data = docSnap.data() ?? {};
        let status = typeof data.status === 'string' ? data.status : '';

        // Transition active paid subscriptions whose paid_till has elapsed
        if (status === 'active') {
          const paidTillMs = toEpochMs(data.paid_till);
          if (paidTillMs !== null && paidTillMs < nowMs) {
            pendingBatch.update(docSnap.ref, {
              status: 'cancelled',
              mrr: 0,
              updated_at: now,
            });
            pendingBatchOps += 1;
            expiredShopsTransitioned += 1;
            status = 'cancelled';

            if (pendingBatchOps >= MAX_BATCH_WRITES) {
              await flushBatch();
            }
          }
        }

        if (status === 'active') {
          activeSubscriptions += 1;
          if (typeof data.mrr === 'number' && Number.isFinite(data.mrr) && data.mrr >= 0) {
            totalMrr += data.mrr;
          } else if (typeof data.plan === 'string' && PLAN_MRR_INR[data.plan]) {
            totalMrr += PLAN_MRR_INR[data.plan];
          }
        } else if (status === 'trial') {
          activeTrials += 1;
        } else if (status === 'cancelled') {
          churnedShops += 1;
        }
      }

      lastDoc = shopsSnapshot.docs[shopsSnapshot.docs.length - 1];
      if (shopsSnapshot.size < PAGE_SIZE) {
        break;
      }
    }

    await flushBatch();

    const denom = activeSubscriptions + activeTrials + churnedShops;
    const conversionRate =
      activeSubscriptions + churnedShops > 0 && denom > 0
        ? Number(((activeSubscriptions / denom) * 100).toFixed(2))
        : 0;

    const metricsDoc = adminDb.collection('metrics').doc('global');
    await metricsDoc.set(
      {
        id: 'global',
        version: 1,
        mrr: totalMrr,
        activeSubscriptions,
        activeTrials,
        churnedShops,
        totalShops,
        trialToPaidConversionRate: conversionRate,
        updatedAt: FieldValue.serverTimestamp(),
        lastReconciledAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    return {
      success: true,
      shopsProcessed: totalShops,
      expiredShopsTransitioned,
      mrr: totalMrr,
    };
  }
);

export async function runGlobalMetrics() {
  return metricsAggregatorFlow();
}
