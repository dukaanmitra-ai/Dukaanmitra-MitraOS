import { NextRequest, NextResponse } from 'next/server';
import { runGlobalMetrics } from '@/ai/flows/metrics-aggregator-flow';
import { verifySharedSecretHeader } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

/**
 * Scheduled Global MRR & Subscription Metrics Reconciliation Cron.
 * Protected via CRON_SECRET Bearer or x-cron-secret header using constant-time verification.
 */
async function handleReconcile(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  const providedSecret = authHeader?.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length)
    : request.headers.get('x-cron-secret');

  if (!verifySharedSecretHeader(providedSecret, process.env.CRON_SECRET)) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const result = await runGlobalMetrics();
    return NextResponse.json({ success: true, result });
  } catch (error) {
    console.error('[Cron] Metrics reconciliation failed:', error);
    return NextResponse.json(
      { success: false, error: 'Metrics reconciliation failed' },
      { status: 500 },
    );
  }
}

export async function GET(request: NextRequest) {
  return handleReconcile(request);
}

export async function POST(request: NextRequest) {
  return handleReconcile(request);
}
