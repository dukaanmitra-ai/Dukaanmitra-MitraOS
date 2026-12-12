import type {
  CanonicalShopPlan,
  CanonicalShopStatus,
  CreateInvoiceInput,
  CreateInvoiceResponse,
  MerchantMrrUpdateInput,
  MerchantMrrUpdateResponse,
  MrrInvoicesResponse,
  MrrMerchantsResponse,
  MrrSummary,
  MrrTrendsResponse,
} from "../../shared/mrrContract";
import {
  assertAdminAccess,
  canAccessInvoices,
  canMutateMrr,
  canReadMrr,
} from "./authAdapter";
import {
  authenticatedApiRequest,
  type AuthenticatedFetchOptions,
} from "./orderAdapter";
import { AdapterError, type AuthSession } from "./types";

export interface MrrApiOptions
  extends Pick<AuthenticatedFetchOptions, "timeoutMs" | "getToken" | "fetchImpl"> {
  baseUrl?: string;
}

function resolveApiBaseUrl(explicitBaseUrl?: string): string {
  if (explicitBaseUrl !== undefined) {
    return explicitBaseUrl.trim().replace(/\/+$/, "");
  }
  const meta = import.meta as ImportMeta & {
    env?: Record<string, string | undefined>;
  };
  const env = typeof meta !== "undefined" && meta.env ? meta.env : {};
  return (env.VITE_MRR_API_BASE_URL ?? "").trim().replace(/\/+$/, "");
}

function buildUrl(baseUrl: string, path: string, query?: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== "") {
        params.set(k, String(v));
      }
    }
  }
  const qs = params.toString();
  return `${baseUrl}${path}${qs ? `?${qs}` : ""}`;
}

export async function fetchMrrSummary(
  session: AuthSession | null | undefined,
  options: MrrApiOptions = {},
): Promise<MrrSummary> {
  assertAdminAccess(session);
  if (!canReadMrr(session)) {
    throw new AdapterError(
      "FORBIDDEN",
      "Your role does not have permission to view MRR analytics.",
    );
  }
  const baseUrl = resolveApiBaseUrl(options.baseUrl);
  return authenticatedApiRequest<MrrSummary>(buildUrl(baseUrl, "/api/mrr/summary"), {
    method: "GET",
    ...options,
  });
}

export async function fetchMrrTrends(
  session: AuthSession | null | undefined,
  params: {
    months?: number;
    plan?: CanonicalShopPlan;
    startMonth?: string;
    endMonth?: string;
  } = {},
  options: MrrApiOptions = {},
): Promise<MrrTrendsResponse> {
  assertAdminAccess(session);
  if (!canReadMrr(session)) {
    throw new AdapterError(
      "FORBIDDEN",
      "Your role does not have permission to view MRR historical trends.",
    );
  }
  const baseUrl = resolveApiBaseUrl(options.baseUrl);
  return authenticatedApiRequest<MrrTrendsResponse>(
    buildUrl(baseUrl, "/api/mrr/trends", {
      months: params.months,
      plan: params.plan,
      startMonth: params.startMonth,
      endMonth: params.endMonth,
    }),
    {
      method: "GET",
      ...options,
    },
  );
}

export async function fetchMrrMerchants(
  session: AuthSession | null | undefined,
  params: {
    status?: CanonicalShopStatus;
    plan?: CanonicalShopPlan;
    search?: string;
    limit?: number;
  } = {},
  options: MrrApiOptions = {},
): Promise<MrrMerchantsResponse> {
  assertAdminAccess(session);
  if (!canReadMrr(session)) {
    throw new AdapterError(
      "FORBIDDEN",
      "Your role does not have permission to view merchant MRR records.",
    );
  }
  const baseUrl = resolveApiBaseUrl(options.baseUrl);
  return authenticatedApiRequest<MrrMerchantsResponse>(
    buildUrl(baseUrl, "/api/mrr/merchants", {
      status: params.status,
      plan: params.plan,
      search: params.search,
      limit: params.limit,
    }),
    {
      method: "GET",
      ...options,
    },
  );
}

export async function updateMerchantMrr(
  session: AuthSession | null | undefined,
  shopId: string,
  payload: MerchantMrrUpdateInput,
  options: MrrApiOptions = {},
): Promise<MerchantMrrUpdateResponse> {
  assertAdminAccess(session, { requireMrrWrite: true });
  if (!canMutateMrr(session)) {
    throw new AdapterError(
      "FORBIDDEN",
      "Only Finance or Super Admin roles can update merchant MRR state.",
    );
  }
  const baseUrl = resolveApiBaseUrl(options.baseUrl);
  return authenticatedApiRequest<MerchantMrrUpdateResponse>(
    buildUrl(baseUrl, `/api/mrr/merchants/${encodeURIComponent(shopId)}`),
    {
      method: "PATCH",
      body: payload,
      ...options,
    },
  );
}

export async function fetchMrrInvoices(
  session: AuthSession | null | undefined,
  params: { shopId?: string } = {},
  options: MrrApiOptions = {},
): Promise<MrrInvoicesResponse> {
  assertAdminAccess(session);
  if (!canAccessInvoices(session)) {
    throw new AdapterError(
      "FORBIDDEN",
      "Only Finance or Super Admin roles can view billing invoices.",
    );
  }
  const baseUrl = resolveApiBaseUrl(options.baseUrl);
  return authenticatedApiRequest<MrrInvoicesResponse>(
    buildUrl(baseUrl, "/api/mrr/invoices", { shopId: params.shopId }),
    {
      method: "GET",
      ...options,
    },
  );
}

export async function createBillingInvoice(
  session: AuthSession | null | undefined,
  payload: CreateInvoiceInput,
  options: MrrApiOptions = {},
): Promise<CreateInvoiceResponse> {
  assertAdminAccess(session, { requireMrrWrite: true });
  if (!canAccessInvoices(session)) {
    throw new AdapterError(
      "FORBIDDEN",
      "Only Finance or Super Admin roles can issue billing invoices.",
    );
  }
  const baseUrl = resolveApiBaseUrl(options.baseUrl);
  return authenticatedApiRequest<CreateInvoiceResponse>(
    buildUrl(baseUrl, "/api/mrr/invoices"),
    {
      method: "POST",
      body: payload,
      ...options,
    },
  );
}

export async function recalculateMrrSnapshot(
  session: AuthSession | null | undefined,
  period?: string,
  options: MrrApiOptions = {},
): Promise<MrrSummary> {
  assertAdminAccess(session, { requireMrrWrite: true });
  const baseUrl = resolveApiBaseUrl(options.baseUrl);
  return authenticatedApiRequest<MrrSummary>(
    buildUrl(baseUrl, "/api/mrr/snapshots/recalculate"),
    {
      method: "POST",
      body: period ? { period } : {},
      ...options,
    },
  );
}
