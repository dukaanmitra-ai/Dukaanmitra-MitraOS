import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { adminDb } from '@/lib/firebase-admin';
import { timingSafeEqualText } from '@/lib/server-auth';
import { addMonths, format } from 'date-fns';
import { sendWhatsAppMessage } from '@/lib/services/whatsapp';

export const dynamic = 'force-dynamic';

const AUTHORITATIVE_PLAN_MRR_INR: Record<string, number> = {
  basic: 1999,
  pro: 4999,
};

function computeNextGlobalMetrics(params: {
  currentMetrics: Record<string, unknown> | null;
  prevStatus: string | undefined;
  prevMrr: number;
  nextStatus: string;
  nextMrr: number;
  now: Date;
}) {
  const cur = params.currentMetrics ?? {};
  const hasExistingDoc = Boolean(params.currentMetrics);
  const safeNum = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;

  const prevActiveMrr = params.prevStatus === 'active' ? Math.max(0, params.prevMrr) : 0;
  const nextActiveMrr = params.nextStatus === 'active' ? Math.max(0, params.nextMrr) : 0;
  const mrr = Math.max(0, safeNum(cur.mrr) - prevActiveMrr + nextActiveMrr);

  let activeSubscriptions = safeNum(cur.activeSubscriptions);
  let activeTrials = safeNum(cur.activeTrials);
  let churnedShops = safeNum(cur.churnedShops);

  if (params.prevStatus !== params.nextStatus) {
    if (params.prevStatus === 'active') activeSubscriptions = Math.max(0, activeSubscriptions - 1);
    else if (params.prevStatus === 'trial') activeTrials = Math.max(0, activeTrials - 1);
    else if (params.prevStatus === 'cancelled') churnedShops = Math.max(0, churnedShops - 1);

    if (params.nextStatus === 'active') activeSubscriptions += 1;
    else if (params.nextStatus === 'trial') activeTrials += 1;
    else if (params.nextStatus === 'cancelled') churnedShops += 1;
  } else if (!hasExistingDoc && params.nextStatus === 'active') {
    activeSubscriptions = Math.max(1, activeSubscriptions);
  } else if (!hasExistingDoc && params.nextStatus === 'cancelled') {
    churnedShops = Math.max(1, churnedShops);
  }

  const countedTotal = activeSubscriptions + activeTrials + churnedShops;
  const totalShops = Math.max(safeNum(cur.totalShops), countedTotal, hasExistingDoc ? 0 : 1);
  const trialToPaidConversionRate =
    activeSubscriptions + churnedShops > 0 && countedTotal > 0
      ? Number(((activeSubscriptions / countedTotal) * 100).toFixed(2))
      : 0;

  return {
    id: 'global',
    version: typeof cur.version === 'number' && Number.isFinite(cur.version) ? cur.version : 1,
    mrr,
    activeSubscriptions,
    activeTrials,
    churnedShops,
    totalShops,
    trialToPaidConversionRate,
    updatedAt: params.now,
  };
}

export async function POST(request: NextRequest) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return NextResponse.json(
      { message: 'Webhook verification not configured' },
      { status: 503 },
    );
  }

  const signature = request.headers.get('x-razorpay-signature')?.trim();
  if (!signature) {
    return NextResponse.json({ message: 'Signature missing' }, { status: 400 });
  }

  const rawBody = await request.text();

  try {
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

    if (!timingSafeEqualText(expectedSignature, signature)) {
      return NextResponse.json({ message: 'Invalid signature' }, { status: 401 });
    }

    const event = JSON.parse(rawBody);
    const eventName = typeof event.event === 'string' ? event.event : 'unknown';

    if (eventName === 'payment.captured') {
      const payment = event.payload?.payment?.entity;
      const razorpayOrderId = payment?.order_id;
      const paymentId = payment?.id;
      const notesShopId = payment?.notes?.shopId;

      if (!razorpayOrderId || !paymentId) {
        return NextResponse.json({ message: 'Invalid webhook payload' }, { status: 400 });
      }

      const firestore = adminDb;
      let shopOwnerPhone = '';
      let shopName = '';
      let shouldNotify = false;
      let alreadyPaid = false;
      const now = new Date();
      const newExpiryDate = addMonths(now, 1);

      await firestore.runTransaction(async (transaction) => {
        const orderQuery = await transaction.get(
          firestore
            .collection('orders')
            .where('razorpayOrderId', '==', razorpayOrderId)
            .limit(1),
        );

        if (orderQuery.empty) {
          throw new Error('ORDER_NOT_FOUND');
        }

        const orderDoc = orderQuery.docs[0];
        const orderData = orderDoc.data();

        // Idempotent guard: already processed
        if (orderData.status === 'paid') {
          alreadyPaid = true;
          return;
        }

        // Cross-check payment metadata & amount against authoritative stored order
        if (notesShopId && orderData.shopId !== notesShopId) {
          throw new Error('ORDER_SHOP_MISMATCH');
        }
        if (
          typeof payment.amount === 'number' &&
          payment.amount !== Number(orderData.amount) * 100
        ) {
          throw new Error('ORDER_AMOUNT_MISMATCH');
        }

        const authoritativeShopId = String(orderData.shopId);
        const authoritativePlan = String(orderData.plan);
        const authoritativeMrr = AUTHORITATIVE_PLAN_MRR_INR[authoritativePlan];
        if (authoritativeMrr === undefined) {
          throw new Error('INVALID_PLAN');
        }

        const shopRef = firestore.collection('shops').doc(authoritativeShopId);
        const metricsRef = firestore.collection('metrics').doc('global');

        const shopDoc = await transaction.get(shopRef);
        if (!shopDoc.exists) {
          throw new Error('SHOP_NOT_FOUND');
        }
        const metricsDoc = await transaction.get(metricsRef);

        const shopData = shopDoc.data() ?? {};
        shopOwnerPhone = shopData.phone || '';
        shopName = shopData.name || '';
        shouldNotify = true;

        const prevStatus = typeof shopData.status === 'string' ? shopData.status : undefined;
        const prevMrr =
          typeof shopData.mrr === 'number' && Number.isFinite(shopData.mrr) ? shopData.mrr : 0;

        const nextMetrics = computeNextGlobalMetrics({
          currentMetrics: metricsDoc.exists
            ? ((metricsDoc.data() ?? {}) as Record<string, unknown>)
            : null,
          prevStatus,
          prevMrr,
          nextStatus: 'active',
          nextMrr: authoritativeMrr,
          now,
        });

        transaction.update(orderDoc.ref, {
          status: 'paid',
          paidAt: now,
          razorpayPaymentId: paymentId,
        });

        const planMrrMap: Record<string, number> = {
          free: 0,
          basic: 1999,
          pro: 4999,
          enterprise: 9999,
        };
        const authoritativeMrr =
          planMrrMap[authoritativePlan] ?? Math.round(Number(orderData.amount) || 0);

        transaction.update(shopRef, {
          status: 'active',
          plan: authoritativePlan,
          mrr: authoritativeMrr,
          paid_till: newExpiryDate,
          updated_at: now,
        });

        transaction.set(metricsRef, nextMetrics, { merge: true });
      });

      if (shouldNotify && shopOwnerPhone) {
        const formattedExpiry = format(newExpiryDate, 'dd MMMM yyyy');
        const confirmationMessage = `Namaste ${shopName || ''} 🎉\n\n₹${payment.amount / 100} payment received successfully.\nDukaanMitra active till ${formattedExpiry}.`;
        await sendWhatsAppMessage(shopOwnerPhone, confirmationMessage);
      }

      return NextResponse.json({ status: 'ok', verified: true, alreadyPaid, event: eventName }, { status: 200 });
    }

    const isRefundEvent =
      eventName === 'refund.created' ||
      eventName === 'refund.processed' ||
      eventName === 'payment.refunded';
    const isCancellationEvent =
      eventName === 'subscription.cancelled' ||
      eventName === 'subscription.halted';

    if (isRefundEvent || isCancellationEvent) {
      const paymentEntity = event.payload?.payment?.entity;
      const refundEntity = event.payload?.refund?.entity;
      const subscriptionEntity = event.payload?.subscription?.entity;

      const razorpayOrderId = paymentEntity?.order_id?.trim() || undefined;
      const razorpayPaymentId =
        refundEntity?.payment_id?.trim() || paymentEntity?.id?.trim() || undefined;
      const razorpayRefundId = refundEntity?.id?.trim() || undefined;
      const notesShopId =
        paymentEntity?.notes?.shopId?.trim() ||
        refundEntity?.notes?.shopId?.trim() ||
        subscriptionEntity?.notes?.shopId?.trim() ||
        undefined;

      if (!razorpayOrderId && !razorpayPaymentId && !notesShopId) {
        return NextResponse.json({ message: 'Invalid webhook payload' }, { status: 400 });
      }

      const firestore = adminDb;
      let alreadyProcessed = false;
      const now = new Date();

      await firestore.runTransaction(async (transaction) => {
        let orderDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
        if (razorpayOrderId) {
          const q = await transaction.get(
            firestore.collection('orders').where('razorpayOrderId', '==', razorpayOrderId).limit(1),
          );
          if (!q.empty) orderDoc = q.docs[0];
        }
        if (!orderDoc && razorpayPaymentId) {
          const q = await transaction.get(
            firestore.collection('orders').where('razorpayPaymentId', '==', razorpayPaymentId).limit(1),
          );
          if (!q.empty) orderDoc = q.docs[0];
        }

        const orderData = orderDoc ? orderDoc.data() : null;
        if (orderData && notesShopId && orderData.shopId !== notesShopId) {
          throw new Error('ORDER_SHOP_MISMATCH');
        }
        if (orderData && (orderData.status === 'refunded' || orderData.status === 'cancelled')) {
          alreadyProcessed = true;
          return;
        }

        const shopId = orderData?.shopId ? String(orderData.shopId) : notesShopId;
        if (!shopId) {
          throw new Error('ORDER_NOT_FOUND');
        }

        const shopRef = firestore.collection('shops').doc(shopId);
        const metricsRef = firestore.collection('metrics').doc('global');
        const shopDoc = await transaction.get(shopRef);
        if (!shopDoc.exists) {
          throw new Error('SHOP_NOT_FOUND');
        }
        const metricsDoc = await transaction.get(metricsRef);

        const shopData = shopDoc.data() ?? {};
        const prevStatus = typeof shopData.status === 'string' ? shopData.status : undefined;
        const prevMrr =
          typeof shopData.mrr === 'number' && Number.isFinite(shopData.mrr) ? shopData.mrr : 0;

        if (!orderDoc && prevStatus === 'cancelled' && prevMrr === 0) {
          alreadyProcessed = true;
          return;
        }

        const nextMetrics = computeNextGlobalMetrics({
          currentMetrics: metricsDoc.exists
            ? ((metricsDoc.data() ?? {}) as Record<string, unknown>)
            : null,
          prevStatus,
          prevMrr,
          nextStatus: 'cancelled',
          nextMrr: 0,
          now,
        });

        if (orderDoc) {
          transaction.update(orderDoc.ref, {
            status: isRefundEvent ? 'refunded' : 'cancelled',
            ...(isRefundEvent
              ? { refundedAt: now, ...(razorpayRefundId ? { razorpayRefundId } : {}) }
              : { cancelledAt: now }),
          });
        }

        transaction.update(shopRef, {
          status: 'cancelled',
          mrr: 0,
          updated_at: now,
        });

        transaction.set(metricsRef, nextMetrics, { merge: true });
      });

      return NextResponse.json(
        { status: 'ok', verified: true, alreadyProcessed, event: eventName },
        { status: 200 },
      );
    }

    return NextResponse.json({ status: 'ok', verified: true, event: eventName }, { status: 200 });
  } catch (error) {
    const code = error instanceof Error ? error.message : 'WEBHOOK_FAILED';
    if (code === 'ORDER_SHOP_MISMATCH' || code === 'ORDER_AMOUNT_MISMATCH' || code === 'INVALID_PLAN') {
      return NextResponse.json({ message: 'Order verification mismatch' }, { status: 400 });
    }
    if (code === 'ORDER_NOT_FOUND' || code === 'SHOP_NOT_FOUND') {
      return NextResponse.json({ message: 'Order or shop not found' }, { status: 404 });
    }
    console.error('[/api/verify-payment] Webhook processing error');
    return NextResponse.json({ message: 'Webhook verification failed' }, { status: 500 });
  }
}
