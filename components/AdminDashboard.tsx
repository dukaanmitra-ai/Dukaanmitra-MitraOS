import React, { useState, useEffect, useCallback } from "react";
import {
  LayoutDashboard,
  Store,
  TrendingUp,
  Search,
  ShieldCheck,
  ArrowUpRight,
  IndianRupee,
  AlertCircle,
  RefreshCw,
  Edit3,
  Lock,
  CheckCircle2,
  X,
} from "lucide-react";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";
import {
  AUTHORITATIVE_MRR_PLAN_CATALOG,
  computeMrrSummary,
  resolveEffectiveMerchantMrr,
  type BillingCycle,
  type CanonicalShopPlan,
  type CanonicalShopStatus,
  type MerchantMrrRecord,
  type MrrSummary,
  type MrrTrendPoint,
} from "../shared/mrrContract";
import {
  getGlobalMetrics,
  subscribePlatformShops,
} from "../services/adapters/adminAdapter";
import {
  assertAdminAccess,
  canMutateMrr,
  canReadMrr,
} from "../services/adapters/authAdapter";
import {
  fetchMrrMerchants,
  fetchMrrSummary,
  fetchMrrTrends,
  recalculateMrrSnapshot,
  updateMerchantMrr,
  type MrrApiOptions,
} from "../services/adapters/mrrAdapter";
import {
  AdapterError,
  type AdminShopSummary,
  type AuthSession,
  type GlobalAdminMetrics,
} from "../services/adapters/types";
import { Button } from "./ui/Button";
import { Card } from "./ui/Card";
import { Input } from "./ui/Input";
import { StatWidget } from "./ui/StatWidget";

interface AdminDashboardProps {
  session?: AuthSession | null;
  mrrApiOptions?: MrrApiOptions;
}

interface EditModalState {
  shopId: string;
  shopName: string;
  plan: CanonicalShopPlan;
  status: CanonicalShopStatus;
  mrr: string;
  billingCycle: BillingCycle;
  reason: string;
}

const PLAN_LABELS: Record<CanonicalShopPlan, string> = {
  free: "Free",
  basic: "Basic",
  pro: "Pro",
  enterprise: "Enterprise",
};

const PLAN_COLORS: Record<CanonicalShopPlan, string> = {
  free: "bg-slate-200 text-slate-700",
  basic: "bg-sky-100 text-sky-700",
  pro: "bg-indigo-100 text-indigo-700",
  enterprise: "bg-amber-100 text-amber-800",
};

const STATUS_COLORS: Record<CanonicalShopStatus, string> = {
  active: "bg-emerald-100 text-emerald-700",
  trial: "bg-blue-100 text-blue-700",
  suspended: "bg-amber-100 text-amber-700",
  cancelled: "bg-rose-100 text-rose-700",
  locked: "bg-slate-200 text-slate-700",
  integrity_lock: "bg-rose-200 text-rose-900",
};

function mapAdminShopToMerchantRecord(shop: AdminShopSummary): MerchantMrrRecord {
  return {
    shopId: shop.id,
    name: shop.name,
    ownerId: shop.ownerId,
    phone: shop.phone,
    whatsapp: shop.whatsapp,
    plan: shop.plan,
    status: shop.status,
    mrr: resolveEffectiveMerchantMrr({
      plan: shop.plan,
      status: shop.status,
      explicitMrr: shop.mrr,
    }),
    billingCycle: "monthly",
    paidTillMs: null,
    trialEndsAtMs: null,
    totalRecoveryInr: shop.totalRecoveryInr,
    totalEntries: shop.totalEntries,
    invoiceCount: 0,
    lastInvoiceStatus: null,
    createdAtMs: shop.createdAtMs,
    updatedAtMs: shop.createdAtMs,
  };
}

export const AdminDashboard: React.FC<AdminDashboardProps> = ({
  session = null,
  mrrApiOptions,
}) => {
  const [merchants, setMerchants] = useState<MerchantMrrRecord[]>([]);
  const [summary, setSummary] = useState<MrrSummary | null>(null);
  const [legacyMetrics, setLegacyMetrics] = useState<GlobalAdminMetrics | null>(null);
  const [usedApiBackend, setUsedApiBackend] = useState(false);
  const [legacyMetricsLoaded, setLegacyMetricsLoaded] = useState(false);
  const [trends, setTrends] = useState<MrrTrendPoint[]>([]);
  const [mrrGrowthPct, setMrrGrowthPct] = useState<number>(0);
  const [trendMonths, setTrendMonths] = useState<3 | 6 | 12>(6);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<AdapterError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [planFilter, setPlanFilter] = useState<CanonicalShopPlan | "all">("all");
  const [editModal, setEditModal] = useState<EditModalState | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const allowMrrRead = canReadMrr(session);
  const allowMrrWrite = canMutateMrr(session);

  const loadFromMrrApi = useCallback(
    async (monthsWindow: number): Promise<boolean> => {
      try {
        const [summaryRes, trendsRes, merchantsRes] = await Promise.all([
          fetchMrrSummary(session, mrrApiOptions),
          fetchMrrTrends(session, { months: monthsWindow }, mrrApiOptions),
          fetchMrrMerchants(session, { limit: 200 }, mrrApiOptions),
        ]);
        setSummary(summaryRes);
        setTrends(trendsRes.points);
        setMrrGrowthPct(trendsRes.mrrGrowthPct);
        setMerchants(merchantsRes.merchants);
        return true;
      } catch (err) {
        if (err instanceof AdapterError && (err.code === "FORBIDDEN" || err.code === "UNAUTHENTICATED")) {
          throw err;
        }
        return false;
      }
    },
    [session, mrrApiOptions],
  );

  useEffect(() => {
    setError(null);
    setNotice(null);
    setLoading(true);
    setUsedApiBackend(false);
    setLegacyMetricsLoaded(false);

    try {
      if (!session) {
        throw new AdapterError(
          "UNAUTHENTICATED",
          "Authentication is required to view platform MRR analytics.",
        );
      }
      if (session.status !== "active") {
        throw new AdapterError(
          session.status === "suspended" ? "ACCOUNT_SUSPENDED" : "ACCOUNT_PENDING",
          `Account status "${session.status}" cannot access admin controls.`,
        );
      }
      if (!allowMrrRead) {
        throw new AdapterError(
          "FORBIDDEN",
          "Your role does not have permission to view platform MRR analytics.",
        );
      }
    } catch (authErr) {
      setError(
        authErr instanceof AdapterError
          ? authErr
          : new AdapterError("FORBIDDEN", "Admin access required."),
      );
      setLoading(false);
      return;
    }

    let active = true;
    let unsubscribeShops: (() => void) | null = null;

    loadFromMrrApi(trendMonths)
      .then((apiLoaded) => {
        if (!active) return;
        if (apiLoaded) {
          setUsedApiBackend(true);
          setLoading(false);
          return;
        }

        // Graceful Firestore fallback when MRR API backend is not configured/reachable
        getGlobalMetrics(session)
          .then((res) => {
            if (active) {
              setLegacyMetrics(res);
              setLegacyMetricsLoaded(true);
            }
          })
          .catch((err) => {
            if (active) {
              setLegacyMetrics(null);
              setLegacyMetricsLoaded(true);
              console.warn("Global metrics notice:", err?.message);
            }
          });

        unsubscribeShops = subscribePlatformShops(session, {
          onData: (shopsList) => {
            if (!active) return;
            const mapped = shopsList.map(mapAdminShopToMerchantRecord);
            setMerchants(mapped);
            const computed = computeMrrSummary(mapped);
            setSummary(computed);
            setTrends([
              {
                period: computed.period,
                mrr: computed.mrr,
                arr: computed.arr,
                arpu: computed.arpu,
                newMrr: computed.newMrr,
                expansionMrr: computed.expansionMrr,
                contractionMrr: computed.contractionMrr,
                churnedMrr: computed.churnedMrr,
                netNewMrr: computed.netNewMrr,
                activeSubscriptions: computed.activeSubscriptions,
                activeTrials: computed.activeTrials,
                churnedShops: computed.churnedShops,
                totalShops: computed.totalShops,
                mrrByPlan: computed.mrrByPlan,
              },
            ]);
            setLoading(false);
          },
          onError: (err) => {
            if (!active) return;
            setError(err);
            setLoading(false);
          },
        });
      })
      .catch((err) => {
        if (!active) return;
        setError(
          err instanceof AdapterError
            ? err
            : new AdapterError("UNKNOWN", "Failed to load MRR dashboard."),
        );
        setLoading(false);
      });

    return () => {
      active = false;
      if (unsubscribeShops) unsubscribeShops();
    };
  }, [session, allowMrrRead, trendMonths, loadFromMrrApi]);

  const handleRecalculate = async () => {
    if (!allowMrrWrite) return;
    setSyncing(true);
    setNotice(null);
    try {
      const refreshed = await recalculateMrrSnapshot(session, undefined, mrrApiOptions);
      setSummary(refreshed);
      await loadFromMrrApi(trendMonths);
      setNotice(`MRR snapshot synchronized for ${refreshed.period}.`);
    } catch (err) {
      setNotice(
        err instanceof Error ? err.message : "Failed to recalculate MRR snapshot.",
      );
    } finally {
      setSyncing(false);
    }
  };

  const openEditModal = (merchant: MerchantMrrRecord) => {
    if (!allowMrrWrite) return;
    setEditError(null);
    setEditModal({
      shopId: merchant.shopId,
      shopName: merchant.name,
      plan: merchant.plan,
      status: merchant.status,
      mrr: String(merchant.mrr),
      billingCycle: merchant.billingCycle,
      reason: "",
    });
  };

  const handleSaveMerchantMrr = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editModal || !allowMrrWrite) return;

    const numericMrr = Number(editModal.mrr);
    if (!Number.isFinite(numericMrr) || numericMrr < 0) {
      setEditError("MRR must be a valid non-negative number.");
      return;
    }

    setSavingEdit(true);
    setEditError(null);
    try {
      const effectiveMrr =
        editModal.status === "active" && editModal.plan !== "free"
          ? numericMrr
          : 0;

      const result = await updateMerchantMrr(
        session,
        editModal.shopId,
        {
          plan: editModal.plan,
          status: editModal.status,
          mrr: effectiveMrr,
          billingCycle: editModal.billingCycle,
          reason: editModal.reason.trim() || undefined,
        },
        mrrApiOptions,
      );

      setMerchants((prev) =>
        prev.map((m) => (m.shopId === result.merchant.shopId ? result.merchant : m)),
      );
      setSummary(result.summary);
      await loadFromMrrApi(trendMonths);
      setNotice(
        `Updated ${result.merchant.name} to ${PLAN_LABELS[result.merchant.plan]} (₹${result.merchant.mrr.toLocaleString("en-IN")}/mo).`,
      );
      setEditModal(null);
    } catch (err) {
      setEditError(
        err instanceof Error ? err.message : "Failed to update merchant MRR.",
      );
    } finally {
      setSavingEdit(false);
    }
  };

  const computedFallback = computeMrrSummary(merchants);
  const activeSummary = summary ?? computedFallback;
  const totalRecovery = merchants.reduce(
    (acc, s) => acc + (s.totalRecoveryInr || 0),
    0,
  );
  const isTelemetryUnavailable =
    !usedApiBackend && legacyMetricsLoaded && !legacyMetrics && merchants.length === 0;
  const totalMrr = usedApiBackend
    ? (summary?.mrr ?? computedFallback.mrr)
    : (legacyMetrics?.mrr ?? computedFallback.mrr);
  const totalArr = usedApiBackend
    ? (summary?.arr ?? totalMrr * 12)
    : totalMrr * 12;
  const activeSubscriptionsCount = usedApiBackend
    ? activeSummary.activeSubscriptions
    : (legacyMetrics?.activeSubscriptions ?? activeSummary.activeSubscriptions);
  const arpu = usedApiBackend
    ? (summary?.arpu ?? computedFallback.arpu)
    : activeSubscriptionsCount > 0
      ? Math.round(totalMrr / activeSubscriptionsCount)
      : 0;
  const netNewMrr = summary?.netNewMrr ?? 0;
  const formattedMrr = isTelemetryUnavailable
    ? "Unavailable"
    : `₹${totalMrr.toLocaleString("en-IN")}`;
  const lastReconciledTimestamp =
    legacyMetrics?.lastReconciledAtMs ?? legacyMetrics?.updatedAtMs ?? null;
  const formattedLastReconciled = lastReconciledTimestamp
    ? new Date(lastReconciledTimestamp).toLocaleString("en-IN", {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : null;
  const rawConversionRate = usedApiBackend
    ? activeSummary.trialToPaidConversionRate
    : (legacyMetrics?.trialToPaidConversionRate ?? activeSummary.trialToPaidConversionRate);
  const conversionPercent = Math.min(100, Math.max(0, rawConversionRate));

  const filteredMerchants = merchants.filter((s) => {
    const matchesSearch =
      s.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      s.whatsapp.includes(searchTerm) ||
      s.phone.includes(searchTerm) ||
      s.shopId.toLowerCase().includes(searchTerm.toLowerCase());
    const matchesPlan = planFilter === "all" || s.plan === planFilter;
    return matchesSearch && matchesPlan;
  });

  if (loading) {
    return (
      <div className="p-8 text-center text-gray-500">
        Loading MRR &amp; Platform Overview...
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-8 max-w-2xl mx-auto">
        <Card className="p-8 border-2 border-rose-200 bg-rose-50/40 space-y-3">
          <div className="flex items-center gap-3 text-rose-700">
            <AlertCircle size={22} />
            <h2 className="text-lg font-black">Admin Access Unavailable</h2>
          </div>
          <p className="text-sm text-slate-700 font-medium">{error.message}</p>
          <p className="text-xs text-slate-500">
            Error Code: <span className="font-mono">{error.code}</span>
          </p>
        </Card>
      </div>
    );
  }

  return (
    <div className="p-8 space-y-8 max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="w-12 h-12 bg-indigo-600 text-white rounded-2xl flex items-center justify-center shadow-lg shadow-indigo-200">
            <ShieldCheck size={28} />
          </div>
          <div>
            <h1 className="text-3xl font-black text-gray-900 tracking-tight">
              MRR &amp; Revenue Command
            </h1>
            <p className="text-gray-500 font-medium">
              DukaanMitra OS Unified Revenue Intelligence · Role:{" "}
              <span className="font-mono text-indigo-600">{session?.role}</span>
              {formattedLastReconciled
                ? ` · Last reconciled: ${formattedLastReconciled}`
                : isTelemetryUnavailable
                  ? " · Global telemetry not yet initialized"
                  : ""}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {allowMrrWrite ? (
            <Button
              variant="outline"
              onClick={handleRecalculate}
              disabled={syncing}
              className="flex items-center gap-2"
            >
              <RefreshCw size={16} className={syncing ? "animate-spin" : ""} />
              {syncing ? "Syncing..." : "Sync MRR Snapshot"}
            </Button>
          ) : (
            <div
              className="flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-100 text-slate-600 text-xs font-bold"
              data-testid="mrr-readonly-badge"
            >
              <Lock size={14} />
              Read-Only Access
            </div>
          )}
          <div className="flex items-center gap-3 bg-white p-2 rounded-2xl shadow-sm border border-gray-100">
            <div className="w-10 h-10 bg-indigo-50 text-indigo-600 rounded-xl flex items-center justify-center">
              <LayoutDashboard size={20} />
            </div>
            <span className="font-bold text-gray-700 pr-4">Studio OS</span>
          </div>
        </div>
      </div>

      {notice && (
        <div
          className="flex items-center gap-2 px-4 py-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm font-semibold"
          role="status"
        >
          <CheckCircle2 size={18} />
          <span>{notice}</span>
        </div>
      )}

      {/* Primary MRR KPI Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
        <StatWidget
          label="Platform MRR"
          value={formattedMrr}
          icon={<IndianRupee size={24} />}
          color="rose"
        />
        <StatWidget
          label="Annual Run Rate (ARR)"
          value={isTelemetryUnavailable ? "—" : `₹${totalArr.toLocaleString("en-IN")}`}
          icon={<TrendingUp size={24} />}
          color="emerald"
        />
        <StatWidget
          label="Active Subscriptions"
          value={isTelemetryUnavailable ? "—" : activeSubscriptionsCount}
          icon={<ArrowUpRight size={24} />}
          color="amber"
        />
        <StatWidget
          label="ARPU / Net New MRR"
          value={`₹${arpu.toLocaleString("en-IN")} (${netNewMrr >= 0 ? "+" : ""}₹${netNewMrr.toLocaleString("en-IN")})`}
          icon={<Store size={24} />}
          color="indigo"
        />
      </div>

      {/* Historical MRR Trend + Plan Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        <Card className="lg:col-span-2 p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-lg font-black text-slate-900">
                Historical MRR Trend
              </h2>
              <p className="text-xs text-slate-500 font-medium">
                Monthly recurring revenue snapshots ({activeSummary.currency}) · MoM Growth:{" "}
                <span
                  className={
                    mrrGrowthPct >= 0
                      ? "text-emerald-600 font-bold"
                      : "text-rose-600 font-bold"
                  }
                >
                  {mrrGrowthPct >= 0 ? "+" : ""}
                  {mrrGrowthPct}%
                </span>
              </p>
            </div>
            <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
              {([3, 6, 12] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setTrendMonths(m)}
                  className={`px-3 py-1 rounded-lg text-xs font-bold transition-colors ${
                    trendMonths === m
                      ? "bg-white text-indigo-600 shadow-sm"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {m}M
                </button>
              ))}
            </div>
          </div>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trends}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="period" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip
                  formatter={(value: number) => [
                    `₹${Number(value).toLocaleString("en-IN")}`,
                    "MRR",
                  ]}
                />
                <Area
                  type="monotone"
                  dataKey="mrr"
                  stroke="#4f46e5"
                  fill="#c7d2fe"
                  strokeWidth={2.5}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card className="p-6 space-y-5">
          <div>
            <h2 className="text-lg font-black text-slate-900">
              MRR by Plan Tier
            </h2>
            <p className="text-xs text-slate-500 font-medium">
              {legacyMetrics?.totalShops ?? activeSummary.totalShops} total shops ·{" "}
              {legacyMetrics?.activeTrials ?? activeSummary.activeTrials} trials ·{" "}
              <span>{isTelemetryUnavailable ? "—" : `${conversionPercent.toFixed(1)}%`}</span> conversion
            </p>
          </div>

          <div className="space-y-4">
            {(["enterprise", "pro", "basic", "free"] as CanonicalShopPlan[]).map(
              (plan) => {
                const bucket = activeSummary.mrrByPlan[plan];
                const sharePct =
                  totalMrr > 0 ? Math.round((bucket.mrr / totalMrr) * 100) : 0;
                return (
                  <div key={plan} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs font-bold">
                      <span className="text-slate-700">
                        {PLAN_LABELS[plan]} ({bucket.shops} active)
                      </span>
                      <span className="font-mono text-slate-900">
                        ₹{bucket.mrr.toLocaleString("en-IN")}
                      </span>
                    </div>
                    <div className="h-2 w-full bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-indigo-600 rounded-full transition-all"
                        style={{ width: `${sharePct}%` }}
                      />
                    </div>
                  </div>
                );
              },
            )}
          </div>

          <div className="pt-4 border-t border-slate-100 grid grid-cols-2 gap-3 text-xs">
            <div className="p-3 rounded-xl bg-emerald-50/70">
              <div className="text-emerald-700 font-semibold">New + Expansion</div>
              <div className="text-sm font-black text-emerald-900 mt-0.5">
                +₹{(activeSummary.newMrr + activeSummary.expansionMrr).toLocaleString("en-IN")}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-rose-50/70">
              <div className="text-rose-700 font-semibold">Contraction + Churn</div>
              <div className="text-sm font-black text-rose-900 mt-0.5">
                -₹{(activeSummary.contractionMrr + activeSummary.churnedMrr).toLocaleString("en-IN")}
              </div>
            </div>
          </div>
          <div className="text-[11px] text-slate-500 font-medium">
            Platform Recovery: ₹{totalRecovery.toLocaleString("en-IN")}
          </div>
        </Card>
      </div>

      {/* Merchant MRR State Table */}
      <Card className="p-0 flex flex-col overflow-hidden">
        <Card.Header className="flex-wrap flex-row items-center justify-between gap-4 p-6 border-b border-slate-100 bg-slate-50/50">
          <div>
            <Card.Title>Merchant Subscription &amp; MRR Ledger</Card.Title>
            <p className="text-xs text-slate-500 mt-0.5">
              Real-time subscription states synchronized with backend MRR aggregation.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <select
              aria-label="Filter by plan"
              value={planFilter}
              onChange={(e) =>
                setPlanFilter(e.target.value as CanonicalShopPlan | "all")
              }
              className="px-3 py-2 text-xs font-bold bg-white border-2 border-slate-100 rounded-xl text-slate-700"
            >
              <option value="all">All Plans</option>
              <option value="enterprise">Enterprise</option>
              <option value="pro">Pro</option>
              <option value="basic">Basic</option>
              <option value="free">Free</option>
            </select>
            <div className="w-64">
              <Input
                placeholder="Search merchants..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                leftIcon={<Search size={16} />}
                className="bg-white border-2 border-slate-100"
              />
            </div>
          </div>
        </Card.Header>

        <div className="overflow-x-auto flex-1">
          {filteredMerchants.length === 0 ? (
            <div className="p-12 text-center text-sm text-slate-500 font-medium">
              No merchants match the current filter.
            </div>
          ) : (
            <table className="w-full text-left">
              <thead>
                <tr className="bg-slate-50/50 text-[10px] font-black text-slate-400 uppercase tracking-[0.18em]">
                  <th className="px-6 py-4">Merchant</th>
                  <th className="px-6 py-4">Plan</th>
                  <th className="px-6 py-4 text-right">Monthly MRR</th>
                  <th className="px-6 py-4 text-right">Recovery</th>
                  <th className="px-6 py-4">Status</th>
                  <th className="px-6 py-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredMerchants.map((m) => (
                  <tr
                    key={m.shopId}
                    className="hover:bg-slate-50/60 transition-colors"
                  >
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 bg-indigo-100 text-indigo-700 rounded-xl flex items-center justify-center font-black text-sm">
                          {m.name[0]?.toUpperCase() ?? "S"}
                        </div>
                        <div>
                          <div className="font-bold text-slate-900 text-sm">
                            {m.name}
                          </div>
                          <div className="text-xs text-slate-500 font-mono">
                            {m.whatsapp || m.phone || m.shopId}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <span
                        className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider ${PLAN_COLORS[m.plan]}`}
                      >
                        {PLAN_LABELS[m.plan]}
                      </span>
                    </td>
                    <td className="px-6 py-4 text-right font-mono font-bold text-slate-900 text-sm">
                      ₹{m.mrr.toLocaleString("en-IN")}
                    </td>
                    <td className="px-6 py-4 text-right font-mono text-xs text-slate-600">
                      ₹{m.totalRecoveryInr.toLocaleString("en-IN")}
                    </td>
                    <td className="px-6 py-4">
                      <span
                        className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider ${STATUS_COLORS[m.status]}`}
                      >
                        {m.status}
                      </span>
                    </td>
                    <td className="px-6 py-4 text-right">
                      {allowMrrWrite ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => openEditModal(m)}
                          data-testid={`edit-mrr-${m.shopId}`}
                          className="inline-flex items-center gap-1.5 text-xs"
                        >
                          <Edit3 size={14} />
                          Edit MRR
                        </Button>
                      ) : (
                        <span className="text-xs text-slate-400 font-medium">
                          View only
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </Card>

      {/* RBAC-Gated Merchant MRR State Update Modal */}
      {editModal && allowMrrWrite && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label={`Update MRR for ${editModal.shopName}`}
        >
          <Card className="w-full max-w-md p-6 bg-white space-y-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-black text-slate-900">
                  Update Merchant MRR
                </h3>
                <p className="text-xs text-slate-500">{editModal.shopName}</p>
              </div>
              <button
                type="button"
                onClick={() => setEditModal(null)}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveMerchantMrr} className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1 text-xs font-bold text-slate-700">
                  <span>Subscription Plan</span>
                  <select
                    aria-label="Subscription Plan"
                    value={editModal.plan}
                    onChange={(e) => {
                      const nextPlan = e.target.value as CanonicalShopPlan;
                      const catalogMrr =
                        AUTHORITATIVE_MRR_PLAN_CATALOG[nextPlan].monthlyMrrInr;
                      setEditModal({
                        ...editModal,
                        plan: nextPlan,
                        mrr:
                          editModal.status === "active"
                            ? String(catalogMrr)
                            : "0",
                      });
                    }}
                    className="w-full px-3 py-2 border border-slate-200 rounded-xl bg-white text-sm"
                  >
                    <option value="free">Free (₹0)</option>
                    <option value="basic">Basic (₹1,999)</option>
                    <option value="pro">Pro (₹4,999)</option>
                    <option value="enterprise">Enterprise (₹9,999+)</option>
                  </select>
                </label>

                <label className="block space-y-1 text-xs font-bold text-slate-700">
                  <span>Subscription Status</span>
                  <select
                    aria-label="Subscription Status"
                    value={editModal.status}
                    onChange={(e) => {
                      const nextStatus = e.target.value as CanonicalShopStatus;
                      setEditModal({
                        ...editModal,
                        status: nextStatus,
                        mrr:
                          nextStatus === "active"
                            ? String(
                                AUTHORITATIVE_MRR_PLAN_CATALOG[editModal.plan]
                                  .monthlyMrrInr,
                              )
                            : "0",
                      });
                    }}
                    className="w-full px-3 py-2 border border-slate-200 rounded-xl bg-white text-sm"
                  >
                    <option value="active">Active</option>
                    <option value="trial">Trial</option>
                    <option value="suspended">Suspended</option>
                    <option value="cancelled">Cancelled</option>
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1 text-xs font-bold text-slate-700">
                  <span>Monthly MRR (₹)</span>
                  <input
                    aria-label="Monthly MRR (INR)"
                    type="number"
                    min={0}
                    step={1}
                    value={editModal.mrr}
                    disabled={
                      editModal.status !== "active" || editModal.plan === "free"
                    }
                    onChange={(e) =>
                      setEditModal({ ...editModal, mrr: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm font-mono disabled:bg-slate-100"
                  />
                </label>

                <label className="block space-y-1 text-xs font-bold text-slate-700">
                  <span>Billing Cycle</span>
                  <select
                    aria-label="Billing Cycle"
                    value={editModal.billingCycle}
                    onChange={(e) =>
                      setEditModal({
                        ...editModal,
                        billingCycle: e.target.value as BillingCycle,
                      })
                    }
                    className="w-full px-3 py-2 border border-slate-200 rounded-xl bg-white text-sm"
                  >
                    <option value="monthly">Monthly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="annual">Annual</option>
                  </select>
                </label>
              </div>

              <label className="block space-y-1 text-xs font-bold text-slate-700">
                <span>Audit Reason (Optional)</span>
                <input
                  aria-label="Audit Reason"
                  type="text"
                  placeholder="e.g., Upgraded to Pro annual billing"
                  value={editModal.reason}
                  onChange={(e) =>
                    setEditModal({ ...editModal, reason: e.target.value })
                  }
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm"
                />
              </label>

              {editError && (
                <div className="text-xs font-semibold text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                  {editError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setEditModal(null)}
                >
                  Cancel
                </Button>
                <Button type="submit" disabled={savingEdit}>
                  {savingEdit ? "Saving..." : "Save MRR State"}
                </Button>
              </div>
            </form>
          </Card>
        </div>
      )}
    </div>
  );
};
