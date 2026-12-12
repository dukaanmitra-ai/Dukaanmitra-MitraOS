import React, { useCallback, useEffect, useState } from "react";
import { AlertCircle, Clock, IndianRupee, RefreshCw, Store } from "lucide-react";
import type { ConsumerLedgerHistoryResponse } from "../services/khata/khataContract";
import { KhataClient } from "../services/khata/khataClient";
import { Button } from "./ui/Button";
import { Card } from "./ui/Card";

export interface ConsumerLedgerViewProps {
  khataClient: KhataClient;
  customerPhone?: string;
}

/**
 * Consumer App Historical Khata View (Strictly Read-Only).
 * Displays a consumer's own historical udhaar & payment entries across shops.
 */
export const ConsumerLedgerView: React.FC<ConsumerLedgerViewProps> = ({
  khataClient,
  customerPhone,
}) => {
  const [data, setData] = useState<ConsumerLedgerHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadConsumerLedger = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await khataClient.getConsumerLedgerHistory({
        customerPhone,
        limit: 100,
      });
      setData(res);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to load your khata history.",
      );
    } finally {
      setLoading(false);
    }
  }, [khataClient, customerPhone]);

  useEffect(() => {
    void loadConsumerLedger();
  }, [loadConsumerLedger]);

  return (
    <div className="space-y-5" data-testid="consumer-ledger-view">
      <Card variant="elevated" className="p-6">
        <div className="flex items-center justify-between gap-4">
          <div>
            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-emerald-50 text-emerald-700 border border-emerald-200">
              Consumer App · Read-Only Passbook
            </span>
            <h2 className="text-xl font-black text-slate-900 mt-1">
              My Khata History
            </h2>
            {data && (
              <p className="text-xs text-slate-500 font-mono mt-0.5">
                Verified Mobile: {data.consumerPhone}
              </p>
            )}
          </div>
          <div className="text-right">
            <p className="text-[10px] font-bold uppercase text-slate-400">
              Total Net Balance
            </p>
            <p
              className={`text-2xl font-black ${
                (data?.totalOutstandingBalance ?? 0) > 0
                  ? "text-rose-600"
                  : "text-emerald-600"
              }`}
              data-testid="consumer-total-balance"
            >
              ₹{(data?.totalOutstandingBalance ?? 0).toLocaleString("en-IN")}
            </p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={loadConsumerLedger}
              disabled={loading}
              className="mt-2"
            >
              <RefreshCw className={`w-3.5 h-3.5 mr-1 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 flex items-center gap-2 rounded-xl bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-700"
            data-testid="consumer-ledger-error"
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {data && data.shopBalances.length > 0 && (
          <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-3">
            {data.shopBalances.map((sb) => (
              <div
                key={sb.shopId}
                className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 flex items-center justify-between"
              >
                <div className="flex items-center gap-2.5">
                  <Store className="w-4 h-4 text-indigo-600" />
                  <div>
                    <p className="text-xs font-bold text-slate-800">{sb.shopId}</p>
                    <p className="text-[11px] text-slate-500">
                      {sb.entryCount} entr{sb.entryCount === 1 ? "y" : "ies"}
                    </p>
                  </div>
                </div>
                <p
                  className={`text-sm font-black ${
                    sb.balance > 0 ? "text-rose-600" : "text-emerald-600"
                  }`}
                >
                  ₹{sb.balance.toLocaleString("en-IN")}
                </p>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card variant="elevated" className="p-6">
        <h3 className="text-sm font-black uppercase tracking-wider text-slate-700 mb-3">
          Transaction Passbook ({data?.entries.length ?? 0})
        </h3>
        {!loading && (!data || data.entries.length === 0) ? (
          <p className="text-sm text-slate-500 py-8 text-center">
            No khata entries recorded yet for your mobile number.
          </p>
        ) : (
          <div className="divide-y divide-slate-100" data-testid="consumer-entries-list">
            {(data?.entries ?? []).map((entry) => (
              <div key={entry.id} className="py-3 flex items-center justify-between gap-3">
                <div className="flex items-start gap-3">
                  <div
                    className={`w-8 h-8 rounded-xl flex items-center justify-center ${
                      entry.type === "udhaar"
                        ? "bg-rose-50 text-rose-600"
                        : "bg-emerald-50 text-emerald-600"
                    }`}
                  >
                    <IndianRupee className="w-4 h-4" />
                  </div>
                  <div>
                    <p className="text-sm font-bold text-slate-900">
                      {entry.items} · <span className="text-slate-500 font-normal">{entry.shopId}</span>
                    </p>
                    <p className="text-[11px] text-slate-400 flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      {new Date(entry.createdAtMs).toLocaleString("en-IN")}
                    </p>
                  </div>
                </div>
                <div className="text-right">
                  <p
                    className={`text-sm font-black ${
                      entry.type === "udhaar" ? "text-rose-600" : "text-emerald-600"
                    }`}
                  >
                    {entry.type === "udhaar" ? "-" : "+"}₹
                    {entry.amount.toLocaleString("en-IN")}
                  </p>
                  <p className="text-[10px] text-slate-500">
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
