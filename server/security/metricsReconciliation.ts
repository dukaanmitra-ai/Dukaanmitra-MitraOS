import crypto from "crypto";
import { FieldPath, type Firestore, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import { getFirebaseAdmin } from "./firebaseAdmin";
import { AUTHORITATIVE_PLAN_CATALOG, type SubscriptionPlanId } from "./payments";

export interface ReconcileGlobalMetricsResult {
  success: true;
  shopsProcessed: number;
  pagesProcessed: number;
  expiredShopsTransitioned: number;
  mrr: number;
  activeSubscriptions: number;
  activeTrials: number;
  churnedShops: number;
  totalShops: number;
  trialToPaidConversionRate: number;
  reconciledAt: string;
}

export interface ReconcileGlobalMetricsOptions {
  db?: Firestore;
  pageSize?: number;
  now?: Date;
}

const DEFAULT_PAGE_SIZE = 500;
const MAX_BATCH_WRITES = 400;

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "object") {
    const rec = value as { toMillis?: () => number; seconds?: number; _seconds?: number };
    if (typeof rec.toMillis === "function") {
      const ms = rec.toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof rec.seconds === "number" && Number.isFinite(rec.seconds)) {
      return rec.seconds * 1000;
    }
    if (typeof rec._seconds === "number" && Number.isFinite(rec._seconds)) {
      return rec._seconds * 1000;
    }
  }
  return null;
}

function resolveAuthoritativeActiveMrr(data: Record<string, unknown>): number {
  if (typeof data.mrr === "number" && Number.isFinite(data.mrr) && data.mrr >= 0) {
    return data.mrr;
  }
  const plan = typeof data.plan === "string" ? data.plan : "";
  if (plan === "basic" || plan === "pro") {
    return AUTHORITATIVE_PLAN_CATALOG[plan as SubscriptionPlanId].amountInr;
  }
  return 0;
}

/**
 * Constant-time shared-secret verification for cron endpoints.
 */
export function verifyCronSecret(
  provided: string | null | undefined,
  expectedSecret: string | undefined,
): boolean {
  const expected = expectedSecret?.trim() ?? "";
  const actual = provided?.trim() ?? "";
  if (!expected || !actual) return false;
  const bufA = Buffer.from(actual, "utf8");
  const bufB = Buffer.from(expected, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Full-collection cursor-paginated reconciliation over `shops`.
 * - Paginates using FieldPath.documentId() so >500 shops are completely processed.
 * - Transitions active paid shops whose `paid_till` has lapsed to `cancelled` with `mrr: 0`.
 * - Writes exact, PII-free aggregates and reconciliation timestamp to `metrics/global`.
 */
export async function reconcileGlobalMetrics(
  options: ReconcileGlobalMetricsOptions = {},
): Promise<ReconcileGlobalMetricsResult> {
  const db = options.db ?? getFirebaseAdmin().db;
  const pageSize = Math.max(1, Math.min(options.pageSize ?? DEFAULT_PAGE_SIZE, 500));
  const now = options.now ?? new Date();
  const nowMs = now.getTime();

  let totalMrr = 0;
  let activeSubscriptions = 0;
  let activeTrials = 0;
  let churnedShops = 0;
  let totalShops = 0;
  let pagesProcessed = 0;
  let expiredShopsTransitioned = 0;

  let lastDoc: QueryDocumentSnapshot | null = null;
  let pendingBatch = db.batch();
  let pendingBatchOps = 0;

  const flushBatch = async () => {
    if (pendingBatchOps > 0) {
      await pendingBatch.commit();
      pendingBatch = db.batch();
      pendingBatchOps = 0;
    }
  };

  while (true) {
    let query = db
      .collection("shops")
      .orderBy(FieldPath.documentId())
      .limit(pageSize);

    if (lastDoc) {
      query = query.startAfter(lastDoc);
    }

    const snap = await query.get();
    if (snap.empty) {
      break;
    }

    pagesProcessed += 1;

    for (const docSnap of snap.docs) {
      totalShops += 1;
      const data = (docSnap.data() ?? {}) as Record<string, unknown>;
      let status = typeof data.status === "string" ? data.status : "";

      if (status === "active") {
        const paidTillMs = toEpochMs(data.paid_till);
        if (paidTillMs !== null && paidTillMs < nowMs) {
          pendingBatch.update(docSnap.ref, {
            status: "cancelled",
            mrr: 0,
            updated_at: now,
          });
          pendingBatchOps += 1;
          expiredShopsTransitioned += 1;
          status = "cancelled";

          if (pendingBatchOps >= MAX_BATCH_WRITES) {
            await flushBatch();
          }
        }
      }

      if (status === "active") {
        activeSubscriptions += 1;
        totalMrr += resolveAuthoritativeActiveMrr(data);
      } else if (status === "trial") {
        activeTrials += 1;
      } else if (status === "cancelled") {
        churnedShops += 1;
      }
    }

    lastDoc = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < pageSize) {
      break;
    }
  }

  await flushBatch();

  const denom = activeSubscriptions + activeTrials + churnedShops;
  const trialToPaidConversionRate =
    activeSubscriptions + churnedShops > 0 && denom > 0
      ? Number(((activeSubscriptions / denom) * 100).toFixed(2))
      : 0;

  await db.collection("metrics").doc("global").set(
    {
      id: "global",
      version: 1,
      mrr: totalMrr,
      activeSubscriptions,
      activeTrials,
      churnedShops,
      totalShops,
      trialToPaidConversionRate,
      updatedAt: now,
      lastReconciledAt: now,
    },
    { merge: true },
  );

  return {
    success: true,
    shopsProcessed: totalShops,
    pagesProcessed,
    expiredShopsTransitioned,
    mrr: totalMrr,
    activeSubscriptions,
    activeTrials,
    churnedShops,
    totalShops,
    trialToPaidConversionRate,
    reconciledAt: now.toISOString(),
  };
}
