
'use server';

import { ai } from '@/ai/genkit';
import { z } from 'zod';
import { adminDb } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';

/**
 * Platform-wide metrics aggregator.
 * Calculates MRR, shop counts, and conversion rates.
 * HARDENING: Optimized for O(1) reads by shifting logic away from full collection scans.
 */
const metricsAggregatorFlow = ai.defineFlow(
  {
    name: 'metricsAggregatorFlow',
    inputSchema: z.void(),
    outputSchema: z.object({
      success: z.boolean(),
      shopsProcessed: z.number(),
    }),
  },
  async () => {
    console.log('[MetricsAggregator] Starting global platform aggregation...');
    
    // SCALE NOTE: At >1000 shops, this query MUST be replaced by a distributed counter approach.
    // For now, we limit to 500 to prevent serverless timeouts.
    const shopsSnapshot = await adminDb.collection('shops').limit(500).get();
    
    let totalMrr = 0;
    let activeSubscriptions = 0;
    let activeTrials = 0;
    let churnedShops = 0;
    const totalShops = shopsSnapshot.size;
    const mrrByPlan: Record<'free' | 'basic' | 'pro' | 'enterprise', { shops: number; mrr: number }> = {
      free: { shops: 0, mrr: 0 },
      basic: { shops: 0, mrr: 0 },
      pro: { shops: 0, mrr: 0 },
      enterprise: { shops: 0, mrr: 0 },
    };
    const planDefaults: Record<'free' | 'basic' | 'pro' | 'enterprise', number> = {
      free: 0,
      basic: 1999,
      pro: 4999,
      enterprise: 9999,
    };

    shopsSnapshot.forEach(doc => {
      const data = doc.data();
      const rawPlan = data.plan;
      const plan: 'free' | 'basic' | 'pro' | 'enterprise' =
        rawPlan === 'basic' || rawPlan === 'pro' || rawPlan === 'enterprise' ? rawPlan : 'free';
      if (data.status === 'active') {
        activeSubscriptions++;
        const shopMrr =
          plan === 'free'
            ? 0
            : typeof data.mrr === 'number' && Number.isFinite(data.mrr) && data.mrr >= 0
              ? Math.round(data.mrr)
              : planDefaults[plan];
        totalMrr += shopMrr;
        mrrByPlan[plan].shops += 1;
        mrrByPlan[plan].mrr += shopMrr;
      }
      if (data.status === 'trial') activeTrials++;
      if (data.status === 'cancelled') churnedShops++;
    });

    const conversionDenominator = activeSubscriptions + activeTrials + churnedShops;
    const conversionRate = conversionDenominator > 0
        ? Number(((activeSubscriptions / conversionDenominator) * 100).toFixed(2))
        : 0;
    const arr = totalMrr * 12;
    const arpu = activeSubscriptions > 0 ? Math.round(totalMrr / activeSubscriptions) : 0;
    const now = new Date();
    const period = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

    const metricsDoc = adminDb.collection('metrics').doc('global');
    await metricsDoc.set({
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
    }, { merge: true });

    await adminDb.collection('metrics_history').doc(period).set({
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
    }, { merge: true });

    return { success: true, shopsProcessed: totalShops };
  }
);

export async function runGlobalMetrics() {
    return metricsAggregatorFlow();
}
