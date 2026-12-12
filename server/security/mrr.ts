import crypto from "crypto";
import {
  AUTHORITATIVE_MRR_PLAN_CATALOG,
  buildTrendPointFromSummary,
  computeMrrGrowthPct,
  computeMrrMovement,
  computeMrrSummary,
  CreateInvoiceSchema,
  formatYearMonth,
  MerchantMrrUpdateSchema,
  MrrMerchantsQuerySchema,
  MrrTrendsQuerySchema,
  normalizeToMonthlyMrr,
  RecalculateSnapshotSchema,
  resolveEffectiveMerchantMrr,
  type BillingCycle,
  type BillingInvoice,
  type CanonicalShopPlan,
  type CanonicalShopStatus,
  type CreateInvoiceResponse,
  type InvoiceStatus,
  type MerchantMrrRecord,
  type MerchantMrrUpdateResponse,
  type MrrInvoicesResponse,
  type MrrMerchantsResponse,
  type MrrMovementTotals,
  type MrrSummary,
  type MrrTrendPoint,
  type MrrTrendsResponse,
} from "../../shared/mrrContract";
import type { ServerAuthContext } from "./authContext";
import { requirePermission } from "./authorization";
import { getFirebaseAdmin, ServerSecurityError } from "./firebaseAdmin";
import { recordSecurityAudit, type AuditSink } from "./guards";

export interface MrrPersistenceAdapter {
  listMerchants: () => Promise<MerchantMrrRecord[]>;
  getMerchant: (shopId: string) => Promise<MerchantMrrRecord | null>;
  saveMerchant: (merchant: MerchantMrrRecord) => Promise<void>;
  listTrendSnapshots: () => Promise<MrrTrendPoint[]>;
  getTrendSnapshot: (period: string) => Promise<MrrTrendPoint | null>;
  saveTrendSnapshot: (point: MrrTrendPoint) => Promise<void>;
  saveGlobalSummary: (summary: MrrSummary) => Promise<void>;
  listInvoices: (shopId?: string) => Promise<BillingInvoice[]>;
  saveInvoice: (invoice: BillingInvoice) => Promise<void>;
}

function toMillis(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (val instanceof Date) return val.getTime();
  if (typeof val === "object") {
    const rec = val as {
      toMillis?: () => number;
      seconds?: number;
      _seconds?: number;
    };
    if (typeof rec.toMillis === "function") return rec.toMillis();
    if (typeof rec.seconds === "number") return rec.seconds * 1000;
    if (typeof rec._seconds === "number") return rec._seconds * 1000;
  }
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizePlan(raw: unknown): CanonicalShopPlan {
  if (raw === "free" || raw === "basic" || raw === "pro" || raw === "enterprise") {
    return raw;
  }
  return "free";
}

function normalizeStatus(raw: unknown): CanonicalShopStatus {
  if (
    raw === "active" ||
    raw === "trial" ||
    raw === "suspended" ||
    raw === "cancelled" ||
    raw === "locked" ||
    raw === "integrity_lock"
  ) {
    return raw;
  }
  return "trial";
}

function normalizeBillingCycle(raw: unknown): BillingCycle {
  if (raw === "monthly" || raw === "quarterly" || raw === "annual") {
    return raw;
  }
  return "monthly";
}

function normalizeInvoiceStatus(raw: unknown): InvoiceStatus | null {
  if (
    raw === "draft" ||
    raw === "issued" ||
    raw === "paid" ||
    raw === "void" ||
    raw === "refunded"
  ) {
    return raw;
  }
  return null;
}

/**
 * Deterministic in-memory persistence adapter for integration tests and local runs.
 */
export function createInMemoryMrrPersistence(seed?: {
  merchants?: MerchantMrrRecord[];
  trends?: MrrTrendPoint[];
  invoices?: BillingInvoice[];
}): MrrPersistenceAdapter {
  const merchants = new Map<string, MerchantMrrRecord>();
  const trends = new Map<string, MrrTrendPoint>();
  const invoices = new Map<string, BillingInvoice>();
  let latestSummary: MrrSummary | null = null;

  for (const m of seed?.merchants ?? []) {
    merchants.set(m.shopId, { ...m });
  }
  for (const t of seed?.trends ?? []) {
    trends.set(t.period, {
      ...t,
      mrrByPlan: {
        free: { ...t.mrrByPlan.free },
        basic: { ...t.mrrByPlan.basic },
        pro: { ...t.mrrByPlan.pro },
        enterprise: { ...t.mrrByPlan.enterprise },
      },
    });
  }
  for (const inv of seed?.invoices ?? []) {
    invoices.set(inv.id, { ...inv });
  }

  return {
    async listMerchants() {
      return Array.from(merchants.values()).map((m) => ({ ...m }));
    },
    async getMerchant(shopId) {
      const m = merchants.get(shopId);
      return m ? { ...m } : null;
    },
    async saveMerchant(merchant) {
      merchants.set(merchant.shopId, { ...merchant });
    },
    async listTrendSnapshots() {
      return Array.from(trends.values())
        .sort((a, b) => a.period.localeCompare(b.period))
        .map((t) => ({
          ...t,
          mrrByPlan: {
            free: { ...t.mrrByPlan.free },
            basic: { ...t.mrrByPlan.basic },
            pro: { ...t.mrrByPlan.pro },
            enterprise: { ...t.mrrByPlan.enterprise },
          },
        }));
    },
    async getTrendSnapshot(period) {
      const t = trends.get(period);
      if (!t) return null;
      return {
        ...t,
        mrrByPlan: {
          free: { ...t.mrrByPlan.free },
          basic: { ...t.mrrByPlan.basic },
          pro: { ...t.mrrByPlan.pro },
          enterprise: { ...t.mrrByPlan.enterprise },
        },
      };
    },
    async saveTrendSnapshot(point) {
      trends.set(point.period, {
        ...point,
        mrrByPlan: {
          free: { ...point.mrrByPlan.free },
          basic: { ...point.mrrByPlan.basic },
          pro: { ...point.mrrByPlan.pro },
          enterprise: { ...point.mrrByPlan.enterprise },
        },
      });
    },
    async saveGlobalSummary(summary) {
      latestSummary = { ...summary };
      void latestSummary;
    },
    async listInvoices(shopId) {
      const all = Array.from(invoices.values()).map((i) => ({ ...i }));
      const filtered = shopId ? all.filter((i) => i.shopId === shopId) : all;
      filtered.sort((a, b) => b.issuedAtMs - a.issuedAtMs);
      return filtered;
    },
    async saveInvoice(invoice) {
      invoices.set(invoice.id, { ...invoice });
    },
  };
}

/**
 * Production Firestore persistence adapter synchronized with `shops`, `invoices`,
 * `metrics/global`, and `metrics_history/{YYYY-MM}`.
 */
export function createFirestoreMrrPersistence(): MrrPersistenceAdapter {
  const { db } = getFirebaseAdmin();

  function mapShopDocToMerchant(
    id: string,
    data: Record<string, unknown>,
  ): MerchantMrrRecord {
    const plan = normalizePlan(data.plan);
    const status = normalizeStatus(data.status);
    const impact = (data.impact_metrics ?? {}) as Record<string, unknown>;
    const explicitMrr =
      typeof data.mrr === "number" && Number.isFinite(data.mrr)
        ? data.mrr
        : undefined;

    return {
      shopId: id,
      name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : id,
      ownerId: typeof data.owner_id === "string" ? data.owner_id : "",
      phone: typeof data.phone === "string" ? data.phone : "",
      whatsapp: typeof data.whatsapp === "string" ? data.whatsapp : "",
      plan,
      status,
      mrr: resolveEffectiveMerchantMrr({ plan, status, explicitMrr }),
      billingCycle: normalizeBillingCycle(data.billing_cycle),
      paidTillMs: toMillis(data.paid_till),
      trialEndsAtMs: toMillis(data.trial_ends_at),
      totalRecoveryInr:
        typeof impact.total_recovery_inr === "number" &&
        Number.isFinite(impact.total_recovery_inr)
          ? impact.total_recovery_inr
          : 0,
      totalEntries:
        typeof impact.total_entries === "number" &&
        Number.isFinite(impact.total_entries)
          ? impact.total_entries
          : 0,
      invoiceCount:
        typeof data.invoice_count === "number" && Number.isFinite(data.invoice_count)
          ? data.invoice_count
          : 0,
      lastInvoiceStatus: normalizeInvoiceStatus(data.last_invoice_status),
      createdAtMs: toMillis(data.created_at),
      updatedAtMs: toMillis(data.updated_at),
    };
  }

  return {
    async listMerchants() {
      const snap = await db.collection("shops").limit(500).get();
      return snap.docs.map((d) =>
        mapShopDocToMerchant(d.id, (d.data() ?? {}) as Record<string, unknown>),
      );
    },
    async getMerchant(shopId) {
      const snap = await db.collection("shops").doc(shopId).get();
      if (!snap.exists) return null;
      return mapShopDocToMerchant(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>,
      );
    },
    async saveMerchant(merchant) {
      await db
        .collection("shops")
        .doc(merchant.shopId)
        .set(
          {
            plan: merchant.plan,
            status: merchant.status,
            mrr: merchant.mrr,
            billing_cycle: merchant.billingCycle,
            paid_till: merchant.paidTillMs ? new Date(merchant.paidTillMs) : null,
            invoice_count: merchant.invoiceCount,
            last_invoice_status: merchant.lastInvoiceStatus,
            updated_at: new Date(merchant.updatedAtMs ?? Date.now()),
          },
          { merge: true },
        );
    },
    async listTrendSnapshots() {
      const snap = await db.collection("metrics_history").orderBy("period", "asc").get();
      return snap.docs.map((d) => d.data() as MrrTrendPoint);
    },
    async getTrendSnapshot(period) {
      const snap = await db.collection("metrics_history").doc(period).get();
      if (!snap.exists) return null;
      return snap.data() as MrrTrendPoint;
    },
    async saveTrendSnapshot(point) {
      await db.collection("metrics_history").doc(point.period).set(point, { merge: true });
    },
    async saveGlobalSummary(summary) {
      await db
        .collection("metrics")
        .doc("global")
        .set(
          {
            ...summary,
            updatedAt: new Date(summary.updatedAtMs),
          },
          { merge: true },
        );
    },
    async listInvoices(shopId) {
      const baseRef = db.collection("invoices");
      const snap = shopId
        ? await baseRef.where("shopId", "==", shopId).limit(200).get()
        : await baseRef.limit(200).get();
      const items = snap.docs.map((d) => d.data() as BillingInvoice);
      items.sort((a, b) => b.issuedAtMs - a.issuedAtMs);
      return items;
    },
    async saveInvoice(invoice) {
      await db.collection("invoices").doc(invoice.id).set(invoice);
    },
  };
}

function accumulateMovements(
  existing: Partial<MrrMovementTotals> | null | undefined,
  delta: MrrMovementTotals,
): MrrMovementTotals {
  const newMrr = (existing?.newMrr ?? 0) + delta.newMrr;
  const expansionMrr = (existing?.expansionMrr ?? 0) + delta.expansionMrr;
  const contractionMrr = (existing?.contractionMrr ?? 0) + delta.contractionMrr;
  const churnedMrr = (existing?.churnedMrr ?? 0) + delta.churnedMrr;
  return {
    newMrr,
    expansionMrr,
    contractionMrr,
    churnedMrr,
    netNewMrr: newMrr + expansionMrr - contractionMrr - churnedMrr,
  };
}

// ============================================================================
// Service Operations (RBAC + Validation + Synchronization + Audit)
// ============================================================================

export async function getMrrSummaryService(params: {
  authContext: ServerAuthContext | undefined | null;
  persistence?: MrrPersistenceAdapter;
  nowMs?: number;
}): Promise<MrrSummary> {
  requirePermission(params.authContext, "mrr:read");
  const persistence = params.persistence ?? createFirestoreMrrPersistence();
  const nowMs = params.nowMs ?? Date.now();
  const currentPeriod = formatYearMonth(new Date(nowMs));

  const [merchants, existingSnapshot] = await Promise.all([
    persistence.listMerchants(),
    persistence.getTrendSnapshot(currentPeriod),
  ]);

  return computeMrrSummary(merchants, {
    period: currentPeriod,
    movements: existingSnapshot ?? undefined,
    nowMs,
  });
}

export async function getMrrTrendsService(params: {
  authContext: ServerAuthContext | undefined | null;
  rawQuery: unknown;
  persistence?: MrrPersistenceAdapter;
  nowMs?: number;
}): Promise<MrrTrendsResponse> {
  requirePermission(params.authContext, "mrr:read");

  const parsed = MrrTrendsQuerySchema.safeParse(params.rawQuery ?? {});
  if (!parsed.success) {
    throw new ServerSecurityError(
      400,
      "INVALID_MRR_QUERY",
      parsed.error.issues[0]?.message ?? "Invalid MRR trends query parameters.",
    );
  }

  const { months, plan, startMonth, endMonth } = parsed.data;
  if (startMonth && endMonth && startMonth > endMonth) {
    throw new ServerSecurityError(
      400,
      "INVALID_MRR_DATE_RANGE",
      "startMonth must be less than or equal to endMonth.",
    );
  }

  const persistence = params.persistence ?? createFirestoreMrrPersistence();
  const nowMs = params.nowMs ?? Date.now();
  const currentPeriod = formatYearMonth(new Date(nowMs));

  const [merchants, storedTrends] = await Promise.all([
    persistence.listMerchants(),
    persistence.listTrendSnapshots(),
  ]);

  // Always synthesize or refresh the live current period so trends match real-time summary
  const existingCurrent = storedTrends.find((t) => t.period === currentPeriod);
  const liveSummary = computeMrrSummary(merchants, {
    period: currentPeriod,
    movements: existingCurrent,
    nowMs,
  });
  const liveCurrentPoint = buildTrendPointFromSummary(liveSummary);

  const byPeriod = new Map<string, MrrTrendPoint>();
  for (const point of storedTrends) {
    byPeriod.set(point.period, point);
  }
  byPeriod.set(currentPeriod, liveCurrentPoint);

  let points = Array.from(byPeriod.values()).sort((a, b) =>
    a.period.localeCompare(b.period),
  );

  if (startMonth) {
    points = points.filter((p) => p.period >= startMonth);
  }
  if (endMonth) {
    points = points.filter((p) => p.period <= endMonth);
  }

  if (points.length > months) {
    points = points.slice(points.length - months);
  }

  if (plan) {
    points = points.map((p) => {
      const bucket = p.mrrByPlan[plan];
      const planMrr = bucket?.mrr ?? 0;
      const planShops = bucket?.shops ?? 0;
      return {
        ...p,
        mrr: planMrr,
        arr: planMrr * 12,
        arpu: planShops > 0 ? Math.round(planMrr / planShops) : 0,
        activeSubscriptions: planShops,
      };
    });
  }

  const latestMrr = points.length > 0 ? points[points.length - 1].mrr : 0;
  const mrrGrowthPct = computeMrrGrowthPct(points);

  return {
    currency: "INR",
    months,
    planFilter: plan ?? null,
    points,
    latestMrr,
    mrrGrowthPct,
  };
}

export async function listMrrMerchantsService(params: {
  authContext: ServerAuthContext | undefined | null;
  rawQuery: unknown;
  persistence?: MrrPersistenceAdapter;
}): Promise<MrrMerchantsResponse> {
  requirePermission(params.authContext, "mrr:read");

  const parsed = MrrMerchantsQuerySchema.safeParse(params.rawQuery ?? {});
  if (!parsed.success) {
    throw new ServerSecurityError(
      400,
      "INVALID_MERCHANTS_QUERY",
      parsed.error.issues[0]?.message ?? "Invalid merchant MRR query parameters.",
    );
  }

  const { status, plan, search, limit } = parsed.data;
  const persistence = params.persistence ?? createFirestoreMrrPersistence();
  let merchants = await persistence.listMerchants();

  if (status) {
    merchants = merchants.filter((m) => m.status === status);
  }
  if (plan) {
    merchants = merchants.filter((m) => m.plan === plan);
  }
  if (search) {
    const q = search.toLowerCase();
    merchants = merchants.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.shopId.toLowerCase().includes(q) ||
        m.phone.includes(q) ||
        m.whatsapp.includes(q),
    );
  }

  merchants.sort((a, b) => b.mrr - a.mrr || (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
  const sliced = merchants.slice(0, limit);
  const totalActiveMrr = sliced.reduce(
    (sum, m) => sum + (m.status === "active" ? m.mrr : 0),
    0,
  );

  return {
    currency: "INR",
    total: merchants.length,
    totalActiveMrr,
    merchants: sliced,
  };
}

export async function updateMerchantMrrService(params: {
  authContext: ServerAuthContext | undefined | null;
  shopId: string;
  rawBody: unknown;
  persistence?: MrrPersistenceAdapter;
  auditSink?: AuditSink;
  nowMs?: number;
}): Promise<MerchantMrrUpdateResponse> {
  const actor = requirePermission(params.authContext, "mrr:write");

  const cleanShopId = (params.shopId || "").trim();
  if (!cleanShopId || cleanShopId.length < 2 || cleanShopId.length > 128) {
    throw new ServerSecurityError(400, "INVALID_SHOP_ID", "A valid shopId is required.");
  }

  const parsed = MerchantMrrUpdateSchema.safeParse(params.rawBody);
  if (!parsed.success) {
    throw new ServerSecurityError(
      400,
      "INVALID_MRR_UPDATE",
      parsed.error.issues[0]?.message ?? "Invalid merchant MRR update payload.",
    );
  }

  const persistence = params.persistence ?? createFirestoreMrrPersistence();
  const existing = await persistence.getMerchant(cleanShopId);
  if (!existing) {
    throw new ServerSecurityError(404, "SHOP_NOT_FOUND", "Target merchant shop not found.");
  }

  const nowMs = params.nowMs ?? Date.now();
  const currentPeriod = formatYearMonth(new Date(nowMs));
  const previousEffectiveMrr = resolveEffectiveMerchantMrr({
    plan: existing.plan,
    status: existing.status,
    explicitMrr: existing.mrr,
  });

  const nextEffectiveMrr = resolveEffectiveMerchantMrr({
    plan: parsed.data.plan,
    status: parsed.data.status,
    explicitMrr: parsed.data.mrr,
  });

  const movement = computeMrrMovement(previousEffectiveMrr, nextEffectiveMrr);

  const updatedMerchant: MerchantMrrRecord = {
    ...existing,
    plan: parsed.data.plan,
    status: parsed.data.status,
    mrr: nextEffectiveMrr,
    billingCycle: parsed.data.billingCycle,
    updatedAtMs: nowMs,
  };

  await persistence.saveMerchant(updatedMerchant);

  const [allMerchants, existingSnapshot] = await Promise.all([
    persistence.listMerchants(),
    persistence.getTrendSnapshot(currentPeriod),
  ]);

  const combinedMovements = accumulateMovements(existingSnapshot, movement);
  const summary = computeMrrSummary(allMerchants, {
    period: currentPeriod,
    movements: combinedMovements,
    nowMs,
  });

  await Promise.all([
    persistence.saveGlobalSummary(summary),
    persistence.saveTrendSnapshot(buildTrendPointFromSummary(summary)),
  ]);

  await recordSecurityAudit(
    {
      actorId: actor.uid,
      actorRole: actor.role,
      action: "mrr:merchant_update",
      targetType: "shop",
      targetId: cleanShopId,
      shopId: cleanShopId,
      outcome: "ALLOW",
      metadata: {
        previousPlan: existing.plan,
        nextPlan: updatedMerchant.plan,
        previousStatus: existing.status,
        nextStatus: updatedMerchant.status,
        previousMrr: previousEffectiveMrr,
        nextMrr: nextEffectiveMrr,
        netNewMrrDelta: movement.netNewMrr,
        reason: parsed.data.reason ?? null,
      },
    },
    params.auditSink,
  );

  return {
    merchant: updatedMerchant,
    movement,
    summary,
  };
}

export async function listInvoicesService(params: {
  authContext: ServerAuthContext | undefined | null;
  shopId?: string;
  persistence?: MrrPersistenceAdapter;
}): Promise<MrrInvoicesResponse> {
  requirePermission(params.authContext, "billing:invoice_read");
  const persistence = params.persistence ?? createFirestoreMrrPersistence();
  const cleanShopId = params.shopId?.trim() || undefined;
  const invoices = await persistence.listInvoices(cleanShopId);

  return {
    currency: "INR",
    total: invoices.length,
    invoices,
  };
}

export async function createInvoiceService(params: {
  authContext: ServerAuthContext | undefined | null;
  rawBody: unknown;
  persistence?: MrrPersistenceAdapter;
  auditSink?: AuditSink;
  nowMs?: number;
}): Promise<CreateInvoiceResponse> {
  const actor = requirePermission(params.authContext, "billing:invoice_write");

  const parsed = CreateInvoiceSchema.safeParse(params.rawBody);
  if (!parsed.success) {
    throw new ServerSecurityError(
      400,
      "INVALID_INVOICE_REQUEST",
      parsed.error.issues[0]?.message ?? "Invalid billing invoice payload.",
    );
  }

  const persistence = params.persistence ?? createFirestoreMrrPersistence();
  const merchant = await persistence.getMerchant(parsed.data.shopId);
  if (!merchant) {
    throw new ServerSecurityError(404, "SHOP_NOT_FOUND", "Target merchant shop not found.");
  }

  const nowMs = params.nowMs ?? Date.now();
  const period = parsed.data.period ?? formatYearMonth(new Date(nowMs));
  const billingCycle = parsed.data.billingCycle;

  const catalogMonthly = AUTHORITATIVE_MRR_PLAN_CATALOG[parsed.data.plan].monthlyMrrInr;
  const cycleMultiplier =
    billingCycle === "annual" ? 12 : billingCycle === "quarterly" ? 3 : 1;
  const amountInr =
    parsed.data.amountInr !== undefined
      ? Math.round(parsed.data.amountInr)
      : catalogMonthly * cycleMultiplier;
  const monthlyEquivalentInr = normalizeToMonthlyMrr(amountInr, billingCycle);

  const invoiceId = `inv_${period.replace("-", "")}_${crypto.randomBytes(6).toString("hex")}`;
  const invoice: BillingInvoice = {
    id: invoiceId,
    shopId: merchant.shopId,
    shopName: merchant.name,
    plan: parsed.data.plan,
    amountInr,
    monthlyEquivalentInr,
    billingCycle,
    currency: "INR",
    status: parsed.data.status,
    period,
    note: parsed.data.note,
    issuedAtMs: nowMs,
    paidAtMs: parsed.data.status === "paid" ? nowMs : null,
    createdBy: actor.uid,
  };

  await persistence.saveInvoice(invoice);

  const previousEffectiveMrr = resolveEffectiveMerchantMrr({
    plan: merchant.plan,
    status: merchant.status,
    explicitMrr: merchant.mrr,
  });

  let updatedMerchant: MerchantMrrRecord = {
    ...merchant,
    invoiceCount: merchant.invoiceCount + 1,
    lastInvoiceStatus: invoice.status,
    updatedAtMs: nowMs,
  };

  let movement: MrrMovementTotals = {
    newMrr: 0,
    expansionMrr: 0,
    contractionMrr: 0,
    churnedMrr: 0,
    netNewMrr: 0,
  };

  if (invoice.status === "paid") {
    const paidTill = new Date(nowMs);
    paidTill.setUTCMonth(paidTill.getUTCMonth() + cycleMultiplier);
    const nextEffectiveMrr = resolveEffectiveMerchantMrr({
      plan: invoice.plan,
      status: "active",
      explicitMrr: monthlyEquivalentInr,
    });
    movement = computeMrrMovement(previousEffectiveMrr, nextEffectiveMrr);
    updatedMerchant = {
      ...updatedMerchant,
      plan: invoice.plan,
      status: "active",
      mrr: nextEffectiveMrr,
      billingCycle,
      paidTillMs: paidTill.getTime(),
    };
  }

  await persistence.saveMerchant(updatedMerchant);

  const [allMerchants, existingSnapshot] = await Promise.all([
    persistence.listMerchants(),
    persistence.getTrendSnapshot(period),
  ]);

  const combinedMovements = accumulateMovements(existingSnapshot, movement);
  const summary = computeMrrSummary(allMerchants, {
    period,
    movements: combinedMovements,
    nowMs,
  });

  await Promise.all([
    persistence.saveGlobalSummary(summary),
    persistence.saveTrendSnapshot(buildTrendPointFromSummary(summary)),
  ]);

  await recordSecurityAudit(
    {
      actorId: actor.uid,
      actorRole: actor.role,
      action: "billing:invoice_create",
      targetType: "invoice",
      targetId: invoiceId,
      shopId: merchant.shopId,
      outcome: "ALLOW",
      metadata: {
        plan: invoice.plan,
        amountInr: invoice.amountInr,
        monthlyEquivalentInr: invoice.monthlyEquivalentInr,
        status: invoice.status,
        period,
      },
    },
    params.auditSink,
  );

  return {
    invoice,
    merchant: updatedMerchant,
    summary,
  };
}

export async function recalculateMrrSnapshotService(params: {
  authContext: ServerAuthContext | undefined | null;
  rawBody: unknown;
  persistence?: MrrPersistenceAdapter;
  auditSink?: AuditSink;
  nowMs?: number;
}): Promise<MrrSummary> {
  const actor = requirePermission(params.authContext, "mrr:write");

  const parsed = RecalculateSnapshotSchema.safeParse(params.rawBody ?? {});
  if (!parsed.success) {
    throw new ServerSecurityError(
      400,
      "INVALID_SNAPSHOT_REQUEST",
      parsed.error.issues[0]?.message ?? "Invalid snapshot recalculation request.",
    );
  }

  const persistence = params.persistence ?? createFirestoreMrrPersistence();
  const nowMs = params.nowMs ?? Date.now();
  const period = parsed.data.period ?? formatYearMonth(new Date(nowMs));

  const [allMerchants, existingSnapshot] = await Promise.all([
    persistence.listMerchants(),
    persistence.getTrendSnapshot(period),
  ]);

  const summary = computeMrrSummary(allMerchants, {
    period,
    movements: existingSnapshot ?? undefined,
    nowMs,
  });

  await Promise.all([
    persistence.saveGlobalSummary(summary),
    persistence.saveTrendSnapshot(buildTrendPointFromSummary(summary)),
  ]);

  await recordSecurityAudit(
    {
      actorId: actor.uid,
      actorRole: actor.role,
      action: "mrr:snapshot_recalculate",
      targetType: "metrics",
      targetId: period,
      outcome: "ALLOW",
      metadata: {
        period,
        mrr: summary.mrr,
        activeSubscriptions: summary.activeSubscriptions,
      },
    },
    params.auditSink,
  );

  return summary;
}
