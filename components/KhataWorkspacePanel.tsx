import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  IndianRupee,
  Laptop,
  RefreshCw,
  Search,
  Sparkles,
  WifiOff,
} from "lucide-react";
import type { MvpRole } from "../services/adapters/types";
import type {
  DurableKhataEntry,
  KhataCustomerSummary,
  KhataParsePreview,
  KhataSurface,
  KhataTransactionType,
} from "../services/khata/khataContract";
import { KhataClient, KhataClientError } from "../services/khata/khataClient";
import { Button } from "./ui/Button";
import { Card } from "./ui/Card";
import { Input } from "./ui/Input";

const READ_ONLY_ROLES = new Set<MvpRole>(["franchise_admin", "developer", "consumer"]);

const SURFACE_LABELS: Record<KhataSurface, string> = {
  studio_web: "Studio Web",
  desktop_exe: "Desktop (.exe)",
  consumer_app: "Consumer App",
  whatsapp: "WhatsApp",
  api: "API",
};

export interface KhataWorkspacePanelProps {
  shopId: string;
  role: MvpRole;
  surface?: "studio_web" | "desktop_exe";
  khataClient?: KhataClient;
  initialEntries?: DurableKhataEntry[];
  initialCustomers?: KhataCustomerSummary[];
  onEntryPersisted?: (entry: DurableKhataEntry) => void;
}

export const KhataWorkspacePanel: React.FC<KhataWorkspacePanelProps> = ({
  shopId,
  role,
  surface = "studio_web",
  khataClient,
  initialEntries = [],
  initialCustomers = [],
  onEntryPersisted,
}) => {
  const canWrite = !READ_ONLY_ROLES.has(role);

  const [rawText, setRawText] = useState("");
  const [preview, setPreview] = useState<KhataParsePreview | null>(null);
  const [editCustomerName, setEditCustomerName] = useState("");
  const [editCustomerPhone, setEditCustomerPhone] = useState("");
  const [editAmount, setEditAmount] = useState("");
  const [editItems, setEditItems] = useState("");
  const [editType, setEditType] = useState<KhataTransactionType>("udhaar");

  const [entries, setEntries] = useState<DurableKhataEntry[]>(initialEntries);
  const [customers, setCustomers] = useState<KhataCustomerSummary[]>(initialCustomers);
  const [syncVersion, setSyncVersion] = useState(0);

  const [filterType, setFilterType] = useState<"all" | KhataTransactionType>("all");
  const [searchQuery, setSearchQuery] = useState("");

  const [isParsing, setIsParsing] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    if (!khataClient || !shopId) return;
    setIsSyncing(true);
    setErrorBanner(null);
    try {
      const history = await khataClient.getMerchantLedgerHistory(shopId, { limit: 100 });
      setEntries(history.entries);
      setCustomers(history.customers);
      setSyncVersion(history.syncVersion);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to load historical ledger.",
      );
    } finally {
      setIsSyncing(false);
    }
  }, [khataClient, shopId]);

  useEffect(() => {
    if (khataClient && initialEntries.length === 0) {
      void loadHistory();
    }
  }, [khataClient, initialEntries.length, loadHistory]);

  const handleDeltaSync = async () => {
    if (!khataClient) return;
    setIsSyncing(true);
    setErrorBanner(null);
    try {
      const delta = await khataClient.syncDelta(shopId, syncVersion);
      if (delta.entries.length > 0) {
        setEntries((prev) => {
          const seen = new Set(prev.map((e) => e.id));
          const merged = [...prev];
          for (const item of delta.entries) {
            if (!seen.has(item.id)) {
              merged.unshift(item);
              seen.add(item.id);
            }
          }
          return merged.sort(
            (a, b) => b.createdAtMs - a.createdAtMs || b.sequenceNumber - a.sequenceNumber,
          );
        });
      }
      setCustomers(delta.customers);
      setSyncVersion(delta.latestSyncVersion);
      setSuccessBanner(
        delta.entries.length > 0
          ? `Synced ${delta.entries.length} new ledger entr${delta.entries.length === 1 ? "y" : "ies"} (v${delta.latestSyncVersion}).`
          : `Ledger is up to date (v${delta.latestSyncVersion}).`,
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "Sync failed.");
    } finally {
      setIsSyncing(false);
    }
  };

  const handleParse = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);
    setSuccessBanner(null);
    if (!rawText.trim()) {
      setErrorBanner("Please enter a Hinglish khata transaction, e.g., '9876543210 Ramesh 300 oil udhaar'.");
      return;
    }
    if (!khataClient) {
      setErrorBanner("Khata API client is not connected in demo mode.");
      return;
    }
    setIsParsing(true);
    try {
      const parsed = await khataClient.parseHinglishKhata({
        shopId,
        rawText: rawText.trim(),
      });
      setPreview(parsed);
      setEditCustomerName(parsed.customerName);
      setEditCustomerPhone(parsed.customerPhone ?? "");
      setEditAmount(String(parsed.amount));
      setEditItems(parsed.items);
      setEditType(parsed.type);
    } catch (err) {
      setPreview(null);
      setErrorBanner(
        err instanceof KhataClientError
          ? `${err.message} (${err.code})`
          : err instanceof Error
            ? err.message
            : "Failed to parse khata text.",
      );
    } finally {
      setIsParsing(false);
    }
  };

  const handleConfirmPersist = async () => {
    if (!preview || !khataClient || !canWrite) return;
    setErrorBanner(null);
    setSuccessBanner(null);

    const parsedAmount = Number(editAmount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setErrorBanner("Amount must be a positive number.");
      return;
    }
    if (!editCustomerPhone.trim()) {
      setErrorBanner("Please enter a valid 10-digit customer phone number before confirming.");
      return;
    }

    setIsConfirming(true);
    try {
      const res = await khataClient.createEntry(
        {
          shopId,
          customerPhone: editCustomerPhone.trim(),
          customerName: editCustomerName.trim() || preview.customerName,
          amount: parsedAmount,
          items: editItems.trim() || preview.items,
          type: editType,
          rawText: preview.rawText,
          parseConfidence: preview.confidence,
          confirmed: true,
        },
        { idempotencyKey: preview.suggestedIdempotencyKey },
      );

      setEntries((prev) => {
        if (prev.some((e) => e.id === res.entry.id)) return prev;
        return [res.entry, ...prev];
      });
      setCustomers((prev) => {
        const idx = prev.findIndex(
          (c) => c.customerPhone === res.customerSummary.customerPhone,
        );
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = res.customerSummary;
          return copy;
        }
        return [res.customerSummary, ...prev];
      });
      setSyncVersion(res.syncVersion);
      setPreview(null);
      setRawText("");
      setSuccessBanner(
        res.idempotentReplay
          ? `Idempotent replay: Entry for ${res.entry.customerName} (₹${res.entry.amount}) was already recorded.`
          : `Saved ${res.entry.type === "udhaar" ? "Udhaar" : "Payment"} of ₹${res.entry.amount.toLocaleString("en-IN")} for ${res.entry.customerName}.`,
      );
      onEntryPersisted?.(res.entry);
    } catch (err) {
      setErrorBanner(
        err instanceof KhataClientError
          ? `${err.message} (${err.code})`
          : err instanceof Error
            ? err.message
            : "Failed to persist khata entry.",
      );
    } finally {
      setIsConfirming(false);
    }
  };

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (filterType !== "all" && entry.type !== filterType) return false;
      if (!q) return true;
      return (
        entry.customerName.toLowerCase().includes(q) ||
        entry.customerPhone.includes(q) ||
        entry.items.toLowerCase().includes(q) ||
        (entry.rawText?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [entries, filterType, searchQuery]);

  const totalOutstanding = useMemo(
    () => customers.reduce((sum, c) => sum + (c.balance > 0 ? c.balance : 0), 0),
    [customers],
  );

  return (
    <div className="space-y-6" data-testid="khata-workspace-panel" data-surface={surface}>
      {/* Header & Cross-Surface Sync Status */}
      <Card variant="elevated" className="p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-5">
          <div>
            <div className="flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-indigo-600" />
              <h3 className="text-lg font-black text-slate-900">
                Hinglish Khata &amp; Durable Historical Ledger
              </h3>
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-100">
                {surface === "desktop_exe" && <Laptop className="w-3 h-3" />}
                {SURFACE_LABELS[surface]}
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-1">
              Type in Hinglish, Hindi, or English (e.g. &quot;9876543210 Ramesh 300 tel udhaar&quot; or &quot;Sunita ne ₹500 jama kiya&quot;).
            </p>
          </div>
          <div className="flex items-center gap-3">
            <div className="text-right">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Total Outstanding
              </p>
              <p className="text-lg font-black text-rose-600">
                ₹{totalOutstanding.toLocaleString("en-IN")}
              </p>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleDeltaSync}
              disabled={isSyncing || !khataClient}
              data-testid="khata-sync-btn"
            >
              <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${isSyncing ? "animate-spin" : ""}`} />
              Sync v{syncVersion}
            </Button>
          </div>
        </div>

        {/* Hinglish Parse Form */}
        <form onSubmit={handleParse} className="flex flex-col sm:flex-row gap-3">
          <Input
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            placeholder="9876543210 Ramesh 300 oil udhaar..."
            aria-label="Hinglish khata entry input"
            data-testid="khata-raw-input"
            disabled={isParsing}
            className="flex-1"
          />
          <Button
            type="submit"
            disabled={isParsing || !rawText.trim()}
            data-testid="khata-parse-btn"
          >
            {isParsing ? "Parsing..." : "Parse & Preview"}
          </Button>
        </form>

        {!canWrite && (
          <div
            className="mt-3 flex items-center gap-2 rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800"
            data-testid="khata-readonly-notice"
          >
            <WifiOff className="w-4 h-4 shrink-0" />
            <span>
              Role <strong>{role}</strong> has read-only access to khata history. Write confirmation is disabled.
            </span>
          </div>
        )}

        {errorBanner && (
          <div
            role="alert"
            className="mt-3 flex items-center gap-2 rounded-xl bg-rose-50 border border-rose-200 px-3 py-2 text-xs font-medium text-rose-700"
            data-testid="khata-error-banner"
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorBanner}</span>
          </div>
        )}

        {successBanner && (
          <div
            role="status"
            className="mt-3 flex items-center gap-2 rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs font-medium text-emerald-800"
            data-testid="khata-success-banner"
          >
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{successBanner}</span>
          </div>
        )}

        {/* Parse Preview & Confirmation Card */}
        {preview && (
          <div
            className="mt-5 rounded-2xl border-2 border-indigo-200 bg-indigo-50/40 p-4 space-y-4"
            data-testid="khata-preview-card"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-sm font-black text-slate-900">
                  Confirm Parsed Khata Entry
                </h4>
                <p className="text-xs text-slate-600">{preview.hindiSummary}</p>
              </div>
              <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-indigo-200 text-indigo-700">
                Confidence: {Math.round(preview.confidence * 100)}%
              </span>
            </div>

            {preview.warnings.length > 0 && (
              <ul className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-2.5 space-y-1">
                {preview.warnings.map((w, idx) => (
                  <li key={idx}>• {w}</li>
                ))}
              </ul>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                  Customer Name
                </label>
                <Input
                  value={editCustomerName}
                  onChange={(e) => setEditCustomerName(e.target.value)}
                  data-testid="preview-customer-name"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                  10-Digit Phone
                </label>
                <Input
                  value={editCustomerPhone}
                  onChange={(e) => setEditCustomerPhone(e.target.value)}
                  placeholder="9876543210"
                  data-testid="preview-customer-phone"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                  Amount (₹)
                </label>
                <Input
                  type="number"
                  value={editAmount}
                  onChange={(e) => setEditAmount(e.target.value)}
                  data-testid="preview-amount"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                  Items / Note
                </label>
                <Input
                  value={editItems}
                  onChange={(e) => setEditItems(e.target.value)}
                  data-testid="preview-items"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                  Type
                </label>
                <select
                  value={editType}
                  onChange={(e) => setEditType(e.target.value as KhataTransactionType)}
                  data-testid="preview-type"
                  className="w-full h-10 rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-800"
                >
                  <option value="udhaar">Udhaar (Credit)</option>
                  <option value="payment">Payment (Jama)</option>
                </select>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setPreview(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={handleConfirmPersist}
                disabled={!canWrite || isConfirming}
                data-testid="khata-confirm-btn"
              >
                {isConfirming ? "Saving..." : "Confirm & Save to Ledger"}
              </Button>
            </div>
          </div>
        )}
      </Card>

      {/* Historical Ledger Table */}
      <Card variant="elevated" className="p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
          <h4 className="text-sm font-black uppercase tracking-wider text-slate-700">
            Historical Ledger ({filteredEntries.length})
          </h4>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search customer, phone, item..."
                className="pl-8 pr-3 py-1.5 rounded-xl border border-slate-200 text-xs"
                data-testid="khata-history-search"
              />
            </div>
            {(["all", "udhaar", "payment"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setFilterType(t)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold capitalize transition-colors ${
                  filterType === t
                    ? "bg-slate-900 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {t}
              </button>
            ))}
          </div>
        </div>

        {filteredEntries.length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-500">
            No historical khata entries match the current filter.
          </div>
        ) : (
          <div className="divide-y divide-slate-100" data-testid="khata-history-list">
            {filteredEntries.map((entry) => (
              <div
                key={entry.id}
                className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="flex items-start gap-3">
                  <div
                    className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                      entry.type === "udhaar"
                        ? "bg-rose-50 text-rose-600"
                        : "bg-emerald-50 text-emerald-600"
                    }`}
                  >
                    <IndianRupee className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-sm text-slate-900">
                        {entry.customerName}
                      </span>
                      <span className="text-xs text-slate-400 font-mono">
                        {entry.customerPhone}
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-slate-100 text-[10px] font-bold text-slate-600">
                        {SURFACE_LABELS[entry.surface]}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 mt-0.5">
                      {entry.items}
                      {entry.rawText ? ` · "${entry.rawText}"` : ""}
                    </p>
                    <p className="text-[10px] text-slate-400 flex items-center gap-1 mt-0.5">
                      <Clock className="w-3 h-3" />
                      {new Date(entry.createdAtMs).toLocaleString("en-IN")} · seq #{entry.sequenceNumber}
                    </p>
                  </div>
                </div>
                <div className="text-right">
                  <p
                    className={`text-base font-black ${
                      entry.type === "udhaar" ? "text-rose-600" : "text-emerald-600"
                    }`}
                  >
                    {entry.type === "udhaar" ? "-" : "+"}₹
                    {entry.amount.toLocaleString("en-IN")}
                  </p>
                  <p className="text-[11px] font-semibold text-slate-500">
                    Bal: ₹{entry.runningBalanceAfter.toLocaleString("en-IN")}
                  </p>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
};
