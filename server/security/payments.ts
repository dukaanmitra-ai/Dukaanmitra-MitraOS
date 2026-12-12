import crypto from "crypto";
import type { Firestore } from "firebase-admin/firestore";
import Razorpay from "razorpay";
import { z } from "zod";
import type { ServerAuthContext } from "./authContext";
import { requireShopOwner } from "./authorization";
import { getFirebaseAdmin, ServerSecurityError } from "./firebaseAdmin";
import {
  recordSecurityAudit,
  verifyHmacSha256Hex,
  type AuditSink,
} from "./guards";

/**
 * Authoritative server-side subscription plan catalog (INR rupees).
 * Clients NEVER supply payment amounts.
 */
export const AUTHORITATIVE_PLAN_CATALOG = Object.freeze({
  basic: { plan: "basic" as const, amountInr: 1999, name: "Basic Plan" },
  pro: { plan: "pro" as const, amountInr: 4999, name: "Pro Plan" },
});

export type SubscriptionPlanId = keyof typeof AUTHORITATIVE_PLAN_CATALOG;

export interface GlobalMetricsSnapshot {
  id: "global";
  version: number;
  mrr: number;
  activeSubscriptions: number;
  activeTrials: number;
  churnedShops: number;
  totalShops: number;
  trialToPaidConversionRate: number;
  updatedAt: Date;
}

/**
 * Pure deterministic calculation of the next `metrics/global` document when a shop
 * transitions between `(prevStatus, prevMrr)` and `(nextStatus, nextMrr)`.
 * Never includes PII.
 */
export function computeGlobalMetricsTransition(params: {
  currentMetrics: Record<string, unknown> | null | undefined;
  prevStatus: string | undefined;
  prevMrr: number;
  nextStatus: string;
  nextMrr: number;
  now?: Date;
}): GlobalMetricsSnapshot {
  const cur = params.currentMetrics ?? {};
  const hasExistingDoc = Boolean(params.currentMetrics);
  const safeNum = (val: unknown): number =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : 0;

  const prevMrr =
    typeof params.prevMrr === "number" && Number.isFinite(params.prevMrr) && params.prevMrr >= 0
      ? params.prevMrr
      : 0;
  const nextMrr =
    typeof params.nextMrr === "number" && Number.isFinite(params.nextMrr) && params.nextMrr >= 0
      ? params.nextMrr
      : 0;

  const prevActiveMrr = params.prevStatus === "active" ? prevMrr : 0;
  const nextActiveMrr = params.nextStatus === "active" ? nextMrr : 0;

  const mrr = Math.max(0, safeNum(cur.mrr) - prevActiveMrr + nextActiveMrr);

  let activeSubscriptions = safeNum(cur.activeSubscriptions);
  let activeTrials = safeNum(cur.activeTrials);
  let churnedShops = safeNum(cur.churnedShops);

  if (params.prevStatus !== params.nextStatus) {
    if (params.prevStatus === "active") {
      activeSubscriptions = Math.max(0, activeSubscriptions - 1);
    } else if (params.prevStatus === "trial") {
      activeTrials = Math.max(0, activeTrials - 1);
    } else if (params.prevStatus === "cancelled") {
      churnedShops = Math.max(0, churnedShops - 1);
    }

    if (params.nextStatus === "active") {
      activeSubscriptions += 1;
    } else if (params.nextStatus === "trial") {
      activeTrials += 1;
    } else if (params.nextStatus === "cancelled") {
      churnedShops += 1;
    }
  } else if (!hasExistingDoc && params.nextStatus === "active") {
    activeSubscriptions = Math.max(1, activeSubscriptions);
  } else if (!hasExistingDoc && params.nextStatus === "cancelled") {
    churnedShops = Math.max(1, churnedShops);
  }

  const countedTotal = activeSubscriptions + activeTrials + churnedShops;
  const totalShops = Math.max(
    safeNum(cur.totalShops),
    countedTotal,
    hasExistingDoc ? 0 : 1,
  );

  const denom = activeSubscriptions + activeTrials + churnedShops;
  const trialToPaidConversionRate =
    activeSubscriptions + churnedShops > 0 && denom > 0
      ? Number(((activeSubscriptions / denom) * 100).toFixed(2))
      : 0;

  return {
    id: "global",
    version:
      typeof cur.version === "number" && Number.isFinite(cur.version)
        ? cur.version
        : 1,
    mrr,
    activeSubscriptions,
    activeTrials,
    churnedShops,
    totalShops,
    trialToPaidConversionRate,
    updatedAt: params.now ?? new Date(),
  };
}

const CreateOrderBodySchema = z
  .object({
    shopId: z.string().trim().min(3).max(128),
    plan: z.enum(["basic", "pro"]),
  })
  .strict(); // Rejects client-supplied `amount`, `currency`, `status`, `userId`, `role`

export interface StoredOrderRecord {
  id: string;
  shopId: string;
  userId: string;
  plan: SubscriptionPlanId;
  amount: number;
  currency: "INR";
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  razorpayRefundId?: string;
  idempotencyKey: string;
  status: "created" | "paid" | "refunded" | "cancelled";
  createdAt: Date;
  paidAt?: Date;
  refundedAt?: Date;
  cancelledAt?: Date;
}

export interface PaymentGatewayClient {
  createOrder: (params: {
    amountPaise: number;
    currency: "INR";
    receipt: string;
    notes: Record<string, string>;
  }) => Promise<{ id: string; amount: number; currency: string; receipt?: string }>;
}

export interface PaymentPersistenceAdapter {
  getShopOwnerUid: (shopId: string) => Promise<string | null>;
  findOrderByIdempotencyKey: (
    userId: string,
    shopId: string,
    idempotencyKey: string,
  ) => Promise<StoredOrderRecord | null>;
  saveOrder: (order: StoredOrderRecord) => Promise<void>;
  markOrderPaidAndActivateShop: (params: {
    razorpayOrderId: string;
    razorpayPaymentId: string;
    expectedShopId?: string;
    paidAmountPaise?: number;
  }) => Promise<{ alreadyPaid: boolean; shopId: string; plan: SubscriptionPlanId; mrr?: number }>;
  revokeOrderAndCancelShop?: (params: {
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    razorpayRefundId?: string;
    expectedShopId?: string;
    reason: "refund" | "cancellation";
  }) => Promise<{ alreadyProcessed: boolean; shopId: string; previousMrr?: number }>;
}

export function validateIdempotencyKey(raw: string | undefined): string {
  const key = raw?.trim() ?? "";
  if (!key || key.length < 8 || key.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(key)) {
    throw new ServerSecurityError(
      400,
      "MISSING_IDEMPOTENCY_KEY",
      "A valid Idempotency-Key header (8–128 alphanumeric/._:- characters) is required.",
    );
  }
  return key;
}

function createDefaultPaymentGateway(): PaymentGatewayClient {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) {
    throw new ServerSecurityError(
      503,
      "PAYMENT_GATEWAY_NOT_CONFIGURED",
      "Payment gateway is not configured on the server.",
    );
  }
  const instance = new Razorpay({ key_id: keyId, key_secret: keySecret });
  return {
    async createOrder({ amountPaise, currency, receipt, notes }) {
      const order = await instance.orders.create({
        amount: amountPaise,
        currency,
        receipt,
        notes,
      });
      return {
        id: order.id,
        amount: Number(order.amount),
        currency: String(order.currency),
        receipt: order.receipt,
      };
    },
  };
}

export function createFirestorePaymentPersistence(
  dbOverride?: Firestore,
): PaymentPersistenceAdapter {
  const db = dbOverride ?? getFirebaseAdmin().db;
  return {
    async getShopOwnerUid(shopId) {
      const snap = await db.collection("shops").doc(shopId).get();
      if (!snap.exists) return null;
      const ownerId = snap.data()?.owner_id;
      return typeof ownerId === "string" ? ownerId : null;
    },
    async findOrderByIdempotencyKey(userId, shopId, idempotencyKey) {
      const deterministicId = `idem_${crypto
        .createHash("sha256")
        .update(`${userId}:${shopId}:${idempotencyKey}`)
        .digest("hex")
        .slice(0, 32)}`;
      const snap = await db.collection("orders").doc(deterministicId).get();
      if (!snap.exists) return null;
      return snap.data() as StoredOrderRecord;
    },
    async saveOrder(order) {
      await db.collection("orders").doc(order.id).create(order);
    },
    async markOrderPaidAndActivateShop({
      razorpayOrderId,
      razorpayPaymentId,
      expectedShopId,
      paidAmountPaise,
    }) {
      return db.runTransaction(async (tx) => {
        const q = await tx.get(
          db.collection("orders").where("razorpayOrderId", "==", razorpayOrderId).limit(1),
        );
        if (q.empty) {
          throw new ServerSecurityError(
            404,
            "ORDER_NOT_FOUND",
            "Matching subscription order not found.",
          );
        }
        const orderDoc = q.docs[0];
        const orderData = orderDoc.data() as StoredOrderRecord;

        if (expectedShopId && orderData.shopId !== expectedShopId) {
          throw new ServerSecurityError(
            400,
            "ORDER_SHOP_MISMATCH",
            "Payment metadata does not match order shop.",
          );
        }

        if (
          typeof paidAmountPaise === "number" &&
          paidAmountPaise !== orderData.amount * 100
        ) {
          throw new ServerSecurityError(
            400,
            "ORDER_AMOUNT_MISMATCH",
            "Paid amount does not match authoritative order amount.",
          );
        }

        if (orderData.status === "paid") {
          return {
            alreadyPaid: true,
            shopId: orderData.shopId,
            plan: orderData.plan,
          };
        }

        const planEntry = AUTHORITATIVE_PLAN_CATALOG[orderData.plan];
        if (!planEntry) {
          throw new ServerSecurityError(
            400,
            "INVALID_PLAN",
            "Order references an unrecognized subscription plan.",
          );
        }

        const shopRef = db.collection("shops").doc(orderData.shopId);
        const metricsRef = db.collection("metrics").doc("global");

        // Perform all Firestore transaction reads before writes
        const shopSnap = await tx.get(shopRef);
        if (!shopSnap.exists) {
          throw new ServerSecurityError(404, "SHOP_NOT_FOUND", "Target shop not found.");
        }
        const metricsSnap = await tx.get(metricsRef);

        const shopData = (shopSnap.data() ?? {}) as Record<string, unknown>;
        const prevStatus = typeof shopData.status === "string" ? shopData.status : undefined;
        const prevMrr =
          typeof shopData.mrr === "number" && Number.isFinite(shopData.mrr) ? shopData.mrr : 0;
        const planMrr = planEntry.amountInr;

        const now = new Date();
        const paidTill = new Date(now);
        paidTill.setMonth(paidTill.getMonth() + 1);

        const nextMetrics = computeGlobalMetricsTransition({
          currentMetrics: metricsSnap.exists
            ? ((metricsSnap.data() ?? {}) as Record<string, unknown>)
            : null,
          prevStatus,
          prevMrr,
          nextStatus: "active",
          nextMrr: planMrr,
          now,
        });

        tx.update(orderDoc.ref, {
          status: "paid",
          paidAt: now,
          razorpayPaymentId,
        });

        tx.update(shopRef, {
          status: "active",
          plan: orderData.plan,
          mrr: planMrr,
          paid_till: paidTill,
          updated_at: now,
        });

        tx.set(metricsRef, nextMetrics, { merge: true });

        return {
          alreadyPaid: false,
          shopId: orderData.shopId,
          plan: orderData.plan,
          mrr: planMrr,
        };
      });
    },
    async revokeOrderAndCancelShop({
      razorpayOrderId,
      razorpayPaymentId,
      razorpayRefundId,
      expectedShopId,
      reason,
    }) {
      return db.runTransaction(async (tx) => {
        let orderDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;

        if (razorpayOrderId) {
          const q = await tx.get(
            db.collection("orders").where("razorpayOrderId", "==", razorpayOrderId).limit(1),
          );
          if (!q.empty) {
            orderDoc = q.docs[0];
          }
        }

        if (!orderDoc && razorpayPaymentId) {
          const q = await tx.get(
            db
              .collection("orders")
              .where("razorpayPaymentId", "==", razorpayPaymentId)
              .limit(1),
          );
          if (!q.empty) {
            orderDoc = q.docs[0];
          }
        }

        const orderData = orderDoc ? (orderDoc.data() as StoredOrderRecord) : null;

        if (
          orderData &&
          expectedShopId &&
          orderData.shopId !== expectedShopId
        ) {
          throw new ServerSecurityError(
            400,
            "ORDER_SHOP_MISMATCH",
            "Refund/cancellation metadata does not match order shop.",
          );
        }

        if (
          orderData &&
          (orderData.status === "refunded" || orderData.status === "cancelled")
        ) {
          return {
            alreadyProcessed: true,
            shopId: orderData.shopId,
          };
        }

        const shopId = orderData?.shopId ?? expectedShopId;
        if (!shopId) {
          throw new ServerSecurityError(
            404,
            "ORDER_NOT_FOUND",
            "Matching subscription order or shop not found for refund/cancellation.",
          );
        }

        const shopRef = db.collection("shops").doc(shopId);
        const metricsRef = db.collection("metrics").doc("global");

        const shopSnap = await tx.get(shopRef);
        if (!shopSnap.exists) {
          throw new ServerSecurityError(404, "SHOP_NOT_FOUND", "Target shop not found.");
        }
        const metricsSnap = await tx.get(metricsRef);

        const shopData = (shopSnap.data() ?? {}) as Record<string, unknown>;
        const prevStatus = typeof shopData.status === "string" ? shopData.status : undefined;
        const prevMrr =
          typeof shopData.mrr === "number" && Number.isFinite(shopData.mrr) ? shopData.mrr : 0;

        if (!orderDoc && prevStatus === "cancelled" && prevMrr === 0) {
          return {
            alreadyProcessed: true,
            shopId,
            previousMrr: 0,
          };
        }

        const now = new Date();
        const nextMetrics = computeGlobalMetricsTransition({
          currentMetrics: metricsSnap.exists
            ? ((metricsSnap.data() ?? {}) as Record<string, unknown>)
            : null,
          prevStatus,
          prevMrr,
          nextStatus: "cancelled",
          nextMrr: 0,
          now,
        });

        if (orderDoc) {
          const orderPatch: Record<string, unknown> = {
            status: reason === "refund" ? "refunded" : "cancelled",
          };
          if (reason === "refund") {
            orderPatch.refundedAt = now;
            if (razorpayRefundId) {
              orderPatch.razorpayRefundId = razorpayRefundId;
            }
          } else {
            orderPatch.cancelledAt = now;
          }
          tx.update(orderDoc.ref, orderPatch);
        }

        tx.update(shopRef, {
          status: "cancelled",
          mrr: 0,
          updated_at: now,
        });

        tx.set(metricsRef, nextMetrics, { merge: true });

        return {
          alreadyProcessed: false,
          shopId,
          previousMrr: prevMrr,
        };
      });
    },
  };
}

/**
 * Authenticated, owner-authorized, idempotent subscription order creation.
 */
export async function createAuthenticatedOrder(params: {
  authContext: ServerAuthContext | undefined | null;
  rawBody: unknown;
  idempotencyKeyHeader: string | undefined;
  gateway?: PaymentGatewayClient;
  persistence?: PaymentPersistenceAdapter;
  auditSink?: AuditSink;
}): Promise<{
  order_id: string;
  id: string;
  amount: number;
  currency: "INR";
  plan: SubscriptionPlanId;
  idempotentReplay: boolean;
}> {
  const idempotencyKey = validateIdempotencyKey(params.idempotencyKeyHeader);

  const parsed = CreateOrderBodySchema.safeParse(params.rawBody);
  if (!parsed.success) {
    throw new ServerSecurityError(
      400,
      "INVALID_ORDER_REQUEST",
      "Invalid order payload. Only shopId and plan ('basic' | 'pro') are accepted.",
    );
  }

  const { shopId, plan } = parsed.data;
  const persistence = params.persistence ?? createFirestorePaymentPersistence();
  const shopOwnerUid = await persistence.getShopOwnerUid(shopId);
  if (!shopOwnerUid) {
    throw new ServerSecurityError(404, "SHOP_NOT_FOUND", "Shop not found.");
  }

  const owner = requireShopOwner(params.authContext, shopId, shopOwnerUid);

  // Check idempotency record first — prevents duplicate Razorpay orders on retries
  const existingOrder = await persistence.findOrderByIdempotencyKey(
    owner.uid,
    shopId,
    idempotencyKey,
  );
  if (existingOrder) {
    if (existingOrder.plan !== plan) {
      throw new ServerSecurityError(
        409,
        "IDEMPOTENCY_KEY_CONFLICT",
        "Idempotency-Key was already used with a different subscription plan.",
      );
    }
    return {
      order_id: existingOrder.razorpayOrderId,
      id: existingOrder.razorpayOrderId,
      amount: existingOrder.amount * 100,
      currency: existingOrder.currency,
      plan: existingOrder.plan,
      idempotentReplay: true,
    };
  }

  const planEntry = AUTHORITATIVE_PLAN_CATALOG[plan];
  const amountPaise = planEntry.amountInr * 100;
  const gateway = params.gateway ?? createDefaultPaymentGateway();

  const deterministicOrderDocId = `idem_${crypto
    .createHash("sha256")
    .update(`${owner.uid}:${shopId}:${idempotencyKey}`)
    .digest("hex")
    .slice(0, 32)}`;

  const razorpayOrder = await gateway.createOrder({
    amountPaise,
    currency: "INR",
    receipt: `dm_${deterministicOrderDocId.slice(0, 24)}`,
    notes: {
      shopId,
      userId: owner.uid,
      plan,
    },
  });

  await persistence.saveOrder({
    id: deterministicOrderDocId,
    shopId,
    userId: owner.uid,
    plan,
    amount: planEntry.amountInr,
    currency: "INR",
    razorpayOrderId: razorpayOrder.id,
    idempotencyKey,
    status: "created",
    createdAt: new Date(),
  });

  await recordSecurityAudit(
    {
      actorId: owner.uid,
      actorRole: owner.role,
      action: "payment:order:create",
      targetType: "order",
      targetId: deterministicOrderDocId,
      shopId,
      outcome: "ALLOW",
      metadata: { plan, amountInr: planEntry.amountInr },
    },
    params.auditSink,
  );

  return {
    order_id: razorpayOrder.id,
    id: razorpayOrder.id,
    amount: amountPaise,
    currency: "INR",
    plan,
    idempotentReplay: false,
  };
}

/**
 * Verifies a Razorpay webhook signature using constant-time HMAC-SHA256 over the exact raw body,
 * never trusting client-supplied payment status, and applies transactional idempotent activation.
 */
export async function verifyRazorpayWebhookPayment(params: {
  rawBody: Buffer | string;
  signatureHeader: string | undefined;
  webhookSecret?: string;
  persistence?: PaymentPersistenceAdapter;
  auditSink?: AuditSink;
}): Promise<{
  verified: boolean;
  alreadyPaid?: boolean;
  alreadyProcessed?: boolean;
  event: string;
}> {
  const secret = (params.webhookSecret ?? process.env.RAZORPAY_WEBHOOK_SECRET ?? "").trim();
  if (!secret) {
    throw new ServerSecurityError(
      503,
      "WEBHOOK_SECRET_NOT_CONFIGURED",
      "Payment webhook verification is not configured.",
    );
  }

  const signature = params.signatureHeader?.trim() ?? "";
  if (!signature) {
    throw new ServerSecurityError(
      400,
      "MISSING_SIGNATURE",
      "Missing x-razorpay-signature header.",
    );
  }

  const valid = verifyHmacSha256Hex({
    secret,
    payload: params.rawBody,
    providedHex: signature,
  });

  if (!valid) {
    await recordSecurityAudit(
      {
        actorId: "razorpay_webhook",
        actorRole: "webhook",
        action: "payment:webhook:verify",
        targetType: "payment",
        outcome: "DENY",
        metadata: { reason: "INVALID_SIGNATURE" },
      },
      params.auditSink,
    );
    throw new ServerSecurityError(
      401,
      "INVALID_WEBHOOK_SIGNATURE",
      "Invalid payment webhook signature.",
    );
  }

  let parsedEvent: {
    event?: string;
    payload?: {
      payment?: {
        entity?: {
          id?: string;
          order_id?: string;
          amount?: number;
          notes?: { shopId?: string };
        };
      };
      refund?: {
        entity?: {
          id?: string;
          payment_id?: string;
          amount?: number;
          notes?: { shopId?: string };
        };
      };
      subscription?: {
        entity?: {
          id?: string;
          notes?: { shopId?: string };
        };
      };
    };
  };

  try {
    parsedEvent = JSON.parse(
      typeof params.rawBody === "string"
        ? params.rawBody
        : params.rawBody.toString("utf8"),
    );
  } catch {
    throw new ServerSecurityError(400, "INVALID_JSON", "Malformed webhook payload.");
  }

  const eventName = typeof parsedEvent.event === "string" ? parsedEvent.event : "unknown";

  if (eventName === "payment.captured") {
    const entity = parsedEvent.payload?.payment?.entity;
    const razorpayOrderId = entity?.order_id?.trim();
    const razorpayPaymentId = entity?.id?.trim();
    const expectedShopId = entity?.notes?.shopId?.trim();
    const paidAmountPaise = typeof entity?.amount === "number" ? entity.amount : undefined;

    if (!razorpayOrderId || !razorpayPaymentId) {
      throw new ServerSecurityError(
        400,
        "INVALID_WEBHOOK_PAYLOAD",
        "Webhook payload missing order_id or payment id.",
      );
    }

    const persistence = params.persistence ?? createFirestorePaymentPersistence();
    const result = await persistence.markOrderPaidAndActivateShop({
      razorpayOrderId,
      razorpayPaymentId,
      expectedShopId,
      paidAmountPaise,
    });

    await recordSecurityAudit(
      {
        actorId: "razorpay_webhook",
        actorRole: "webhook",
        action: result.alreadyPaid
          ? "payment:webhook:duplicate"
          : "payment:webhook:captured",
        targetType: "order",
        targetId: razorpayOrderId,
        shopId: result.shopId,
        outcome: "ALLOW",
        metadata: {
          plan: result.plan,
          alreadyPaid: result.alreadyPaid,
          mrr: result.mrr,
        },
      },
      params.auditSink,
    );

    return {
      verified: true,
      alreadyPaid: result.alreadyPaid,
      event: eventName,
    };
  }

  const isRefundEvent =
    eventName === "refund.created" ||
    eventName === "refund.processed" ||
    eventName === "payment.refunded";
  const isCancellationEvent =
    eventName === "subscription.cancelled" ||
    eventName === "subscription.halted";

  if (isRefundEvent || isCancellationEvent) {
    const paymentEntity = parsedEvent.payload?.payment?.entity;
    const refundEntity = parsedEvent.payload?.refund?.entity;
    const subscriptionEntity = parsedEvent.payload?.subscription?.entity;

    const razorpayOrderId = paymentEntity?.order_id?.trim() || undefined;
    const razorpayPaymentId =
      refundEntity?.payment_id?.trim() || paymentEntity?.id?.trim() || undefined;
    const razorpayRefundId = refundEntity?.id?.trim() || undefined;
    const expectedShopId =
      paymentEntity?.notes?.shopId?.trim() ||
      refundEntity?.notes?.shopId?.trim() ||
      subscriptionEntity?.notes?.shopId?.trim() ||
      undefined;

    if (!razorpayOrderId && !razorpayPaymentId && !expectedShopId) {
      throw new ServerSecurityError(
        400,
        "INVALID_WEBHOOK_PAYLOAD",
        "Refund or cancellation webhook payload missing order_id, payment_id, and shopId.",
      );
    }

    const persistence = params.persistence ?? createFirestorePaymentPersistence();
    if (!persistence.revokeOrderAndCancelShop) {
      throw new ServerSecurityError(
        500,
        "PERSISTENCE_UNSUPPORTED",
        "Refund/cancellation persistence handler is not configured.",
      );
    }

    const reason = isRefundEvent ? "refund" : "cancellation";
    const result = await persistence.revokeOrderAndCancelShop({
      razorpayOrderId,
      razorpayPaymentId,
      razorpayRefundId,
      expectedShopId,
      reason,
    });

    await recordSecurityAudit(
      {
        actorId: "razorpay_webhook",
        actorRole: "webhook",
        action: result.alreadyProcessed
          ? `payment:webhook:${reason}_duplicate`
          : `payment:webhook:${reason}`,
        targetType: "shop",
        targetId: razorpayOrderId ?? razorpayPaymentId ?? result.shopId,
        shopId: result.shopId,
        outcome: "ALLOW",
        metadata: {
          event: eventName,
          alreadyProcessed: result.alreadyProcessed,
          previousMrr: result.previousMrr,
        },
      },
      params.auditSink,
    );

    return {
      verified: true,
      alreadyProcessed: result.alreadyProcessed,
      event: eventName,
    };
  }

  return { verified: true, event: eventName };
}
