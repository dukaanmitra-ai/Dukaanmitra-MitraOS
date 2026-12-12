import { NextRequest, NextResponse } from 'next/server';
import { runGlobalMetrics } from '@/ai/flows/metrics-aggregator-flow';
import { NextAuthError, verifyNextRequestAuth } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

/**
 * Server-side metrics reconciliation trigger for Super Admin / Franchise Admin.
 * Called after manual MRR or shop status overrides so `metrics/global` reflects changes immediately.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await verifyNextRequestAuth(request);
    if (auth.role !== 'super_admin' && auth.role !== 'franchise_admin') {
      return NextResponse.json(
        { success: false, error: 'Forbidden: platform admin privileges required' },
        { status: 403 },
      );
    }

    const result = await runGlobalMetrics();
    return NextResponse.json({ success: true, result });
  } catch (error) {
    if (error instanceof NextAuthError) {
      return NextResponse.json(
        { success: false, code: error.code, error: error.message },
        { status: error.status },
      );
    }
    console.error('[/api/admin/reconcile-metrics] Reconciliation failed:', error);
    return NextResponse.json(
      { success: false, error: 'Metrics reconciliation failed' },
      { status: 500 },
    );
  }
}
