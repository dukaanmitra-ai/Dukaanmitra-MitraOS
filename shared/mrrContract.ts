import { z } from "zod";

/**
 * Canonical MRR Tracking, Subscription & Billing Invoice Contract
 *
 * Shared across DukaanMitra OS backend APIs (`server/apiRouter.ts`, `server/security/*`),
 * Studio OS web/desktop adapters (`services/adapters/*`), and UI dashboards.
 */

// ============================================================================
// 1. 5-Tier RBAC + Legacy Role Taxonomy
// ============================================================================

export const FIVE_TIER_ROLES = [
  "super_admin",
  "finance",
  "operations",
  "support",
  "developer",
] as const;

export type FiveTierRole = (typeof FIVE_TIER_ROLES)[number];

export const LEGACY_ROLES = ["owner", "staff", "franchise_admin"] as const;
export type LegacyRole = (typeof LEGACY_ROLES)[number];

export const ALL_PLATFORM_ROLES = [
  ...FIVE_TIER_ROLES,
  ...LEGACY_ROLES,
] as const;

export type UnifiedPlatformRole = (typeof ALL_PLATFORM_ROLES)[number];

export const MRR_READ_ROLES: ReadonlySet<UnifiedPlatformRole> = new Set([
  "super_admin",
  "finance",
  "operations",
  "franchise_admin",
]);

export const MRR_WRITE_ROLES: ReadonlySet<UnifiedPlatformRole> = new Set([
  "super_admin",
  "finance",
]);

export const INVOICE_READ_ROLES: ReadonlySet<UnifiedPlatformRole> = new Set([
  "super_admin",
  "finance",
]);

export const INVOICE_WRITE_ROLES: ReadonlySet<UnifiedPlatformRole> = new Set([
  "super_admin",
  "finance",
]);

// ============================================================================
// 2. Canonical Subscription Plans, Billing Cycles & Invoice Statuses
// ============================================================================

export const SHOP_PLANS = ["free", "basic", "pro", "enterprise"] as const;
export type CanonicalShopPlan = (typeof SHOP_PLANS)[number];

export const SHOP_STATUSES = [
  "active",
  "trial",
  "suspended",
  "cancelled",
  "locked",
  "integrity_lock",
] as const;
export type CanonicalShopStatus = (typeof SHOP_STATUSES)[number];

export const BILLING_CYCLES = ["monthly", "quarterly", "annual"] as const;
export type BillingCycle = (typeof BILLING_CYCLES)[number];

export const INVOICE_STATUSES = [
  "draft",
  "issued",
  "paid",
  "void",
  "refunded",
] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export interface PlanCatalogEntry {
  readonly plan: CanonicalShopPlan;
  readonly name: string;
  readonly monthlyMrrInr: number;
  readonly allowCustomMrr: boolean;
}

export const AUTHORITATIVE_MRR_PLAN_CATALOG: Readonly<
  Record<CanonicalShopPlan, PlanCatalogEntry>
> = Object.freeze({
  free: {
    plan: "free",
    name: "Free Tier",
    monthlyMrrInr: 0,
    allowCustomMrr: false,
  },
  basic: {
    plan: "basic",
    name: "Basic Plan",
    monthlyMrrInr: 1999,
    allowCustomMrr: true,
  },
  pro: {
    plan: "pro",
    name: "Pro Plan",
    monthlyMrrInr: 4999,
    allowCustomMrr: true,
  },
  enterprise: {
    plan: "enterprise",
    name: "Enterprise Plan",
    monthlyMrrInr: 9999,
    allowCustomMrr: true,
  },
});

export const MRR_CONTRACT_VERSION = 2;
export const MAX_MERCHANT_MRR_INR = 10_000_000;

// ============================================================================
// 3. Canonical Domain Entities & API Responses
// ============================================================================

export interface BillingInvoice {
  id: string;
  shopId: string;
  shopName: string;
  plan: CanonicalShopPlan;
  amountInr: number;
  monthlyEquivalentInr: number;
  billingCycle: BillingCycle;
  currency: "INR";
  status: InvoiceStatus;
  period: string; // YYYY-MM
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  note?: string;
  issuedAtMs: number;
  paidAtMs: number | null;
  createdBy: string;
}

export interface MerchantMrrRecord {
  shopId: string;
  name: string;
  ownerId: string;
  phone: string;
  whatsapp: string;
  plan: CanonicalShopPlan;
  status: CanonicalShopStatus;
  mrr: number;
  billingCycle: BillingCycle;
  paidTillMs: number | null;
  trialEndsAtMs: number | null;
  totalRecoveryInr: number;
  totalEntries: number;
  invoiceCount: number;
  lastInvoiceStatus: InvoiceStatus | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
}

export interface PlanMrrBucket {
  shops: number;
  mrr: number;
}

export type MrrBreakdownByPlan = Record<CanonicalShopPlan, PlanMrrBucket>;

export interface MrrMovementTotals {
  newMrr: number;
  expansionMrr: number;
  contractionMrr: number;
  churnedMrr: number;
  netNewMrr: number;
}

export interface MrrSummary extends MrrMovementTotals {
  id: string;
  version: number;
  currency: "INR";
  period: string; // YYYY-MM
  mrr: number;
  arr: number;
  arpu: number;
  activeSubscriptions: number;
  activeTrials: number;
  churnedShops: number;
  totalShops: number;
  trialToPaidConversionRate: number;
  mrrByPlan: MrrBreakdownByPlan;
  updatedAtMs: number;
}

export interface MrrTrendPoint extends MrrMovementTotals {
  period: string; // YYYY-MM
  mrr: number;
  arr: number;
  arpu: number;
  activeSubscriptions: number;
  activeTrials: number;
  churnedShops: number;
  totalShops: number;
  mrrByPlan: MrrBreakdownByPlan;
}

export interface MrrTrendsResponse {
  currency: "INR";
  months: number;
  planFilter: CanonicalShopPlan | null;
  points: MrrTrendPoint[];
  latestMrr: number;
  mrrGrowthPct: number;
}

export interface MrrMerchantsResponse {
  currency: "INR";
  total: number;
  totalActiveMrr: number;
  merchants: MerchantMrrRecord[];
}

export interface MerchantMrrUpdateResponse {
  merchant: MerchantMrrRecord;
  movement: MrrMovementTotals;
  summary: MrrSummary;
}

export interface MrrInvoicesResponse {
  currency: "INR";
  total: number;
  invoices: BillingInvoice[];
}

export interface CreateInvoiceResponse {
  invoice: BillingInvoice;
  merchant: MerchantMrrRecord;
  summary: MrrSummary;
}

// ============================================================================
// 4. Strict Zod Input Validation Schemas
// ============================================================================

export const YearMonthSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Period must be in YYYY-MM format.");

export const MrrTrendsQuerySchema = z
  .object({
    months: z.coerce
      .number()
      .int("months must be an integer.")
      .min(1, "months must be between 1 and 36.")
      .max(36, "months must be between 1 and 36.")
      .optional()
      .default(6),
    plan: z.enum(SHOP_PLANS).optional(),
    startMonth: YearMonthSchema.optional(),
    endMonth: YearMonthSchema.optional(),
  })
  .strict();

export const MrrMerchantsQuerySchema = z
  .object({
    status: z.enum(SHOP_STATUSES).optional(),
    plan: z.enum(SHOP_PLANS).optional(),
    search: z.string().trim().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional().default(100),
  })
  .strict();

export const MerchantMrrUpdateSchema = z
  .object({
    plan: z.enum(SHOP_PLANS),
    status: z.enum(SHOP_STATUSES),
    mrr: z
      .number()
      .finite("MRR must be a finite number.")
      .min(0, "MRR cannot be negative.")
      .max(MAX_MERCHANT_MRR_INR, `MRR cannot exceed ₹${MAX_MERCHANT_MRR_INR}.`)
      .optional(),
    billingCycle: z.enum(BILLING_CYCLES).optional().default("monthly"),
    reason: z.string().trim().min(2).max(300).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.plan === "free" && val.mrr !== undefined && val.mrr > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mrr"],
        message: "Free plan merchants cannot have a positive MRR.",
      });
    }
    if (val.status !== "active" && val.mrr !== undefined && val.mrr > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mrr"],
        message: "Non-active merchants cannot have a positive MRR.",
      });
    }
  });

export type MerchantMrrUpdateInput = z.infer<typeof MerchantMrrUpdateSchema>;

export const CreateInvoiceSchema = z
  .object({
    shopId: z.string().trim().min(2).max(128),
    plan: z.enum(SHOP_PLANS),
    amountInr: z
      .number()
      .finite("Invoice amount must be a finite number.")
      .min(0, "Invoice amount cannot be negative.")
      .max(MAX_MERCHANT_MRR_INR * 12)
      .optional(),
    billingCycle: z.enum(BILLING_CYCLES).optional().default("monthly"),
    status: z.enum(["draft", "issued", "paid"]).optional().default("issued"),
    period: YearMonthSchema.optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export type CreateInvoiceInput = z.infer<typeof CreateInvoiceSchema>;

export const RecalculateSnapshotSchema = z
  .object({
    period: YearMonthSchema.optional(),
  })
  .strict();

// ============================================================================
// 5. Pure Deterministic MRR Calculation Helpers
// ============================================================================

export function formatYearMonth(date: Date = new Date()): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function normalizeToMonthlyMrr(
  amountInr: number,
  billingCycle: BillingCycle = "monthly",
): number {
  if (!Number.isFinite(amountInr) || amountInr <= 0) {
    return 0;
  }
  switch (billingCycle) {
    case "quarterly":
      return Math.round(amountInr / 3);
    case "annual":
      return Math.round(amountInr / 12);
    case "monthly":
    default:
      return Math.round(amountInr);
  }
}

export function resolveEffectiveMerchantMrr(params: {
  plan: CanonicalShopPlan;
  status: CanonicalShopStatus;
  explicitMrr?: number;
}): number {
  if (params.status !== "active" || params.plan === "free") {
    return 0;
  }
  if (
    typeof params.explicitMrr === "number" &&
    Number.isFinite(params.explicitMrr) &&
    params.explicitMrr >= 0
  ) {
    return Math.round(params.explicitMrr);
  }
  return AUTHORITATIVE_MRR_PLAN_CATALOG[params.plan].monthlyMrrInr;
}

export function computeMrrMovement(
  previousMrr: number,
  nextMrr: number,
): MrrMovementTotals {
  const prev = Number.isFinite(previousMrr) && previousMrr > 0 ? Math.round(previousMrr) : 0;
  const next = Number.isFinite(nextMrr) && nextMrr > 0 ? Math.round(nextMrr) : 0;

  let newMrr = 0;
  let expansionMrr = 0;
  let contractionMrr = 0;
  let churnedMrr = 0;

  if (prev === 0 && next > 0) {
    newMrr = next;
  } else if (prev > 0 && next === 0) {
    churnedMrr = prev;
  } else if (next > prev) {
    expansionMrr = next - prev;
  } else if (next < prev) {
    contractionMrr = prev - next;
  }

  return {
    newMrr,
    expansionMrr,
    contractionMrr,
    churnedMrr,
    netNewMrr: newMrr + expansionMrr - contractionMrr - churnedMrr,
  };
}

export function emptyPlanBreakdown(): MrrBreakdownByPlan {
  return {
    free: { shops: 0, mrr: 0 },
    basic: { shops: 0, mrr: 0 },
    pro: { shops: 0, mrr: 0 },
    enterprise: { shops: 0, mrr: 0 },
  };
}

export function computeMrrSummary(
  merchants: ReadonlyArray<{
    plan: CanonicalShopPlan;
    status: CanonicalShopStatus;
    mrr?: number;
  }>,
  options: {
    period?: string;
    movements?: Partial<MrrMovementTotals>;
    nowMs?: number;
  } = {},
): MrrSummary {
  const mrrByPlan = emptyPlanBreakdown();
  let totalMrr = 0;
  let activeSubscriptions = 0;
  let activeTrials = 0;
  let churnedShops = 0;

  for (const merchant of merchants) {
    const plan: CanonicalShopPlan = SHOP_PLANS.includes(merchant.plan)
      ? merchant.plan
      : "free";
    const status = merchant.status;

    if (status === "active") {
      activeSubscriptions += 1;
      const effectiveMrr = resolveEffectiveMerchantMrr({
        plan,
        status,
        explicitMrr: merchant.mrr,
      });
      totalMrr += effectiveMrr;
      mrrByPlan[plan].shops += 1;
      mrrByPlan[plan].mrr += effectiveMrr;
    } else if (status === "trial") {
      activeTrials += 1;
    } else if (status === "cancelled") {
      churnedShops += 1;
    }
  }

  const totalShops = merchants.length;
  const conversionDenominator = activeSubscriptions + activeTrials + churnedShops;
  const trialToPaidConversionRate =
    conversionDenominator > 0
      ? Number(((activeSubscriptions / conversionDenominator) * 100).toFixed(2))
      : 0;
  const arpu =
    activeSubscriptions > 0 ? Math.round(totalMrr / activeSubscriptions) : 0;

  const newMrr = Math.max(0, Math.round(options.movements?.newMrr ?? 0));
  const expansionMrr = Math.max(0, Math.round(options.movements?.expansionMrr ?? 0));
  const contractionMrr = Math.max(0, Math.round(options.movements?.contractionMrr ?? 0));
  const churnedMrr = Math.max(0, Math.round(options.movements?.churnedMrr ?? 0));
  const netNewMrr = newMrr + expansionMrr - contractionMrr - churnedMrr;

  return {
    id: "global",
    version: MRR_CONTRACT_VERSION,
    currency: "INR",
    period: options.period ?? formatYearMonth(),
    mrr: totalMrr,
    arr: totalMrr * 12,
    arpu,
    activeSubscriptions,
    activeTrials,
    churnedShops,
    totalShops,
    trialToPaidConversionRate,
    newMrr,
    expansionMrr,
    contractionMrr,
    churnedMrr,
    netNewMrr,
    mrrByPlan,
    updatedAtMs: options.nowMs ?? Date.now(),
  };
}

export function buildTrendPointFromSummary(summary: MrrSummary): MrrTrendPoint {
  return {
    period: summary.period,
    mrr: summary.mrr,
    arr: summary.arr,
    arpu: summary.arpu,
    newMrr: summary.newMrr,
    expansionMrr: summary.expansionMrr,
    contractionMrr: summary.contractionMrr,
    churnedMrr: summary.churnedMrr,
    netNewMrr: summary.netNewMrr,
    activeSubscriptions: summary.activeSubscriptions,
    activeTrials: summary.activeTrials,
    churnedShops: summary.churnedShops,
    totalShops: summary.totalShops,
    mrrByPlan: {
      free: { ...summary.mrrByPlan.free },
      basic: { ...summary.mrrByPlan.basic },
      pro: { ...summary.mrrByPlan.pro },
      enterprise: { ...summary.mrrByPlan.enterprise },
    },
  };
}

export function computeMrrGrowthPct(points: ReadonlyArray<MrrTrendPoint>): number {
  if (points.length < 2) return 0;
  const previous = points[points.length - 2].mrr;
  const current = points[points.length - 1].mrr;
  if (previous <= 0) {
    return current > 0 ? 100 : 0;
  }
  return Number((((current - previous) / previous) * 100).toFixed(2));
}
