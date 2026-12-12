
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

    const mrrByPlan: Record<'free' | 'basic' | 'pro' | 'enterprise', { shops: number; mrr: number }> = {
      free: { shops: 0, mrr: 0 },
      basic: { shops: 0, mrr: 0 },
      pro: { shops: 0, mrr: 0 },
      enterprise: { shops: 0, mrr: 0 },
    };
    const planDefaults: Record<'free' | 'basic' | 'pro' | 'enterprise', number> = {
      free: 0,
      basic: PLAN_MRR_INR.basic,
      pro: PLAN_MRR_INR.pro,
      enterprise: 9999,
    };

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
        const rawPlan = data.plan;
        const plan: 'free' | 'basic' | 'pro' | 'enterprise' =
          rawPlan === 'basic' || rawPlan === 'pro' || rawPlan === 'enterprise' ? rawPlan : 'free';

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
          const shopMrr =
            plan === 'free'
              ? 0
              : typeof data.mrr === 'number' && Number.isFinite(data.mrr) && data.mrr >= 0
                ? Math.round(data.mrr)
                : planDefaults[plan];
          totalMrr += shopMrr;
          mrrByPlan[plan].shops += 1;
          mrrByPlan[plan].mrr += shopMrr;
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

    const conversionDenominator = activeSubscriptions + activeTrials + churnedShops;
    const conversionRate =
      activeSubscriptions + churnedShops > 0 && conversionDenominator > 0
        ? Number(((activeSubscriptions / conversionDenominator) * 100).toFixed(2))
        : 0;
    const arr = totalMrr * 12;
    const arpu = activeSubscriptions > 0 ? Math.round(totalMrr / activeSubscriptions) : 0;
    const period = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

    const metricsDoc = adminDb.collection('metrics').doc('global');
    await metricsDoc.set(
      {
        id: 'global',
        version: 2,
        currency: 'INR',
        period,
        mrr: totalMrr,
        arr,
        arpu,
        activeSubscriptions,
        activeTrials,
        churnedShops,
        totalShops,
        trialToPaidConversionRate: conversionRate,
        mrrByPlan,
        updatedAt: FieldValue.serverTimestamp(),
        lastReconciledAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    await adminDb
      .collection('metrics_history')
      .doc(period)
      .set(
        {
          period,
          mrr: totalMrr,
          arr,
          arpu,
          activeSubscriptions,
          activeTrials,
          churnedShops,
          totalShops,
          mrrByPlan,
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
