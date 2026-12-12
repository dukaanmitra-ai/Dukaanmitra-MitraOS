import type { Transaction } from "../../types";

export interface TemporalForecastResult {
  predicted_revenue: number[];
  projected_mrr: number;
  historical_daily_avg: number;
  growth_rate_pct: number;
  confidence_interval: string;
  growth_strategy: string;
  data_points: number;
  udhaar_exposure: number;
}

function normalizeDateKey(rawDate: string | undefined, fallbackIdx: number): string {
  if (typeof rawDate === "string" && rawDate.trim()) {
    const parsed = Date.parse(rawDate);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString().slice(0, 10);
    }
    const isoMatch = rawDate.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    if (isoMatch) {
      return isoMatch[1];
    }
  }
  const base = new Date(Date.UTC(2026, 0, 1 + fallbackIdx));
  return base.toISOString().slice(0, 10);
}

/**
 * Computes a deterministic, transaction-backed temporal revenue and MRR forecast.
 * Groups realized inflows (`sale` and `payment`) by day, fits an ordinary least squares
 * trend with recency-weighted smoothing, and derives confidence & strategy from actual data.
 */
export function computeTemporalForecast(
  transactions: ReadonlyArray<Partial<Transaction>>,
  horizonDays = 7,
): TemporalForecastResult {
  const safeHorizon = Math.max(1, Math.min(30, Math.floor(horizonDays)));

  if (!Array.isArray(transactions) || transactions.length === 0) {
    return {
      predicted_revenue: Array.from({ length: safeHorizon }, () => 0),
      projected_mrr: 0,
      historical_daily_avg: 0,
      growth_rate_pct: 0,
      confidence_interval: "Low (0% — insufficient transaction history)",
      growth_strategy:
        "Record daily cash sales and udhaar recoveries to generate a data-backed MRR forecast.",
      data_points: 0,
      udhaar_exposure: 0,
    };
  }

  const dailyInflow = new Map<string, number>();
  let udhaarExposure = 0;
  let realizedCount = 0;

  transactions.forEach((tx, idx) => {
    const amount = Number(tx?.amount ?? 0);
    if (!Number.isFinite(amount) || amount <= 0) {
      return;
    }
    const txType = (tx?.type || "sale").toLowerCase();
    const dateKey = normalizeDateKey(tx?.date, idx);

    if (txType === "udhaar") {
      udhaarExposure += amount;
      return;
    }

    // Realized revenue inflows: 'sale' and 'payment'
    realizedCount += 1;
    dailyInflow.set(dateKey, (dailyInflow.get(dateKey) ?? 0) + amount);
  });

  const sortedDays = Array.from(dailyInflow.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const series = sortedDays.map(([, total]) => total);
  const n = series.length;

  if (n === 0) {
    return {
      predicted_revenue: Array.from({ length: safeHorizon }, () => 0),
      projected_mrr: 0,
      historical_daily_avg: 0,
      growth_rate_pct: 0,
      confidence_interval: "Low (credit-only ledger, no realized inflows)",
      growth_strategy:
        udhaarExposure > 0
          ? `Prioritize collecting ₹${Math.round(udhaarExposure)} in pending udhaar via WhatsApp UPI reminders before extending new credit.`
          : "Record realized sales or payments to establish a revenue baseline.",
      data_points: 0,
      udhaar_exposure: Math.round(udhaarExposure * 100) / 100,
    };
  }

  const mean = series.reduce((sum, v) => sum + v, 0) / n;

  // Ordinary least squares regression y = intercept + slope * x
  let slope = 0;
  let intercept = mean;
  if (n >= 2) {
    const xMean = (n - 1) / 2;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      const dx = i - xMean;
      num += dx * (series[i] - mean);
      den += dx * dx;
    }
    slope = den > 0 ? num / den : 0;
    intercept = mean - slope * xMean;
  }

  // Project forward for `safeHorizon` periods (clamped non-negative)
  const predicted_revenue: number[] = [];
  for (let step = 0; step < safeHorizon; step++) {
    const x = n + step;
    const rawProjection = intercept + slope * x;
    // Dampen extreme downward or upward extrapolation slightly when sample size is small
    const damping = n < 4 ? 0.65 : 1.0;
    const damped = mean + (rawProjection - mean) * damping;
    predicted_revenue.push(Math.max(0, Math.round(damped * 100) / 100));
  }

  const avgProjectedDaily =
    predicted_revenue.reduce((sum, v) => sum + v, 0) / predicted_revenue.length;
  const projected_mrr = Math.round(avgProjectedDaily * 30 * 100) / 100;

  // Compute percentage growth rate across the observed window
  const baseline = series[0] > 0 ? series[0] : mean;
  const growth_rate_pct =
    baseline > 0
      ? Math.round(((avgProjectedDaily - baseline) / baseline) * 1000) / 10
      : 0;

  // Compute dynamic confidence interval based on sample count & relative volatility
  const variance =
    series.reduce((sum, v) => sum + (v - mean) ** 2, 0) / Math.max(1, n);
  const stdDev = Math.sqrt(variance);
  const cv = mean > 0 ? stdDev / mean : 1;

  let confidenceScore = 70;
  if (n >= 14) confidenceScore = 95;
  else if (n >= 7) confidenceScore = 90;
  else if (n >= 4) confidenceScore = 82;
  else if (n >= 2) confidenceScore = 75;
  else confidenceScore = 60;

  const penalty = Math.min(20, Math.round(cv * 20));
  const finalConfidence = Math.max(50, Math.min(98, confidenceScore - penalty));
  const confidence_interval = `${finalConfidence}%`;

  // Data-driven growth strategy
  const totalRealized = series.reduce((sum, v) => sum + v, 0);
  const udhaarRatio = totalRealized > 0 ? udhaarExposure / totalRealized : 0;

  let growth_strategy: string;
  if (udhaarRatio > 0.35) {
    growth_strategy =
      "Credit Recovery Focus: Pending udhaar exceeds 35% of realized inflows — automate WhatsApp UPI nudges before scaling inventory spend.";
  } else if (slope > mean * 0.03) {
    growth_strategy =
      "High-Growth Scaling: Revenue trend is accelerating — increase safety stock on fast-moving SKUs to avoid stockouts.";
  } else if (slope < -mean * 0.03) {
    growth_strategy =
      "Retention & Re-engagement: Daily revenue is softening — launch targeted WhatsApp repeat-buyer offers and review SKU pricing.";
  } else {
    growth_strategy =
      "Steady Margin Optimization: Revenue is stable — bundle high-margin staples and optimize supplier reorder points.";
  }

  return {
    predicted_revenue,
    projected_mrr,
    historical_daily_avg: Math.round(mean * 100) / 100,
    growth_rate_pct,
    confidence_interval,
    growth_strategy,
    data_points: realizedCount,
    udhaar_exposure: Math.round(udhaarExposure * 100) / 100,
  };
}
