import type {
  ConsumerLedgerHistoryResponse,
  KhataEntryCreateRequest,
  KhataEntryCreateResponse,
  KhataErrorEnvelope,
  KhataParsePreview,
  KhataParseRequest,
  KhataSurface,
  KhataSyncDeltaResponse,
  KhataTransactionType,
  MerchantLedgerHistoryResponse,
} from "./khataContract";

export class KhataClientError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fieldErrors?: Record<string, string>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    fieldErrors?: Record<string, string>,
  ) {
    super(message);
    this.name = "KhataClientError";
    this.statusCode = statusCode;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

export interface KhataClientOptions {
  baseUrl?: string;
  surface: KhataSurface;
  getAuthToken: () => Promise<string | null> | string | null;
  fetchImpl?: typeof fetch;
}

export interface MerchantHistoryFilters {
  customerPhone?: string;
  type?: KhataTransactionType;
  surface?: KhataSurface;
  search?: string;
  fromMs?: number;
  toMs?: number;
  sinceVersion?: number;
  limit?: number;
  offset?: number;
}

export interface ConsumerHistoryFilters {
  customerPhone?: string;
  shopId?: string;
  type?: KhataTransactionType;
  limit?: number;
  offset?: number;
}

/**
 * Unified typed Khata & Historical Ledger API client shared across:
 * - Studio OS Web Workspace (`studio_web`)
 * - Desktop (.exe) Client (`desktop_exe`)
 * - Consumer App (`consumer_app`)
 */
export class KhataClient {
  private readonly baseUrl: string;
  readonly surface: KhataSurface;
  private readonly getAuthToken: () => Promise<string | null> | string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: KhataClientOptions) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.surface = options.surface;
    this.getAuthToken = options.getAuthToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private async request<T>(
    path: string,
    init: {
      method: "GET" | "POST" | "PATCH" | "DELETE";
      body?: unknown;
      headers?: Record<string, string>;
    },
  ): Promise<T> {
    const token = await this.getAuthToken();
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Khata-Surface": this.surface,
      ...(init.headers ?? {}),
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });

    const data = (await res.json().catch(() => null)) as
      | (T & { ok?: boolean })
      | KhataErrorEnvelope
      | null;

    if (!res.ok) {
      const errObj =
        data && typeof data === "object" && "error" in data && data.error
          ? (data as KhataErrorEnvelope).error
          : null;
      throw new KhataClientError(
        res.status,
        errObj?.code ?? `HTTP_${res.status}`,
        errObj?.message ?? `Khata request failed with status ${res.status}.`,
        errObj?.fieldErrors,
      );
    }

    return data as T;
  }

  async parseHinglishKhata(
    params: Omit<KhataParseRequest, "surface">,
  ): Promise<KhataParsePreview> {
    const res = await this.request<{ ok: true; preview: KhataParsePreview }>(
      "/api/khata/parse",
      {
        method: "POST",
        body: {
          ...params,
          surface: this.surface,
        },
      },
    );
    return res.preview;
  }

  async createEntry(
    input: Omit<KhataEntryCreateRequest, "surface">,
    options?: { idempotencyKey?: string },
  ): Promise<KhataEntryCreateResponse> {
    const idemKey = options?.idempotencyKey ?? input.idempotencyKey;
    return this.request<KhataEntryCreateResponse>("/api/khata/entries", {
      method: "POST",
      headers: idemKey ? { "Idempotency-Key": idemKey } : undefined,
      body: {
        ...input,
        surface: this.surface,
        source: input.source ?? this.surface,
        idempotencyKey: idemKey,
      },
    });
  }

  async getMerchantLedgerHistory(
    shopId: string,
    filters: MerchantHistoryFilters = {},
  ): Promise<MerchantLedgerHistoryResponse> {
    const qs = new URLSearchParams();
    if (filters.customerPhone) qs.set("customerPhone", filters.customerPhone);
    if (filters.type) qs.set("type", filters.type);
    if (filters.surface) qs.set("surface", filters.surface);
    if (filters.search) qs.set("search", filters.search);
    if (typeof filters.fromMs === "number") qs.set("fromMs", String(filters.fromMs));
    if (typeof filters.toMs === "number") qs.set("toMs", String(filters.toMs));
    if (typeof filters.sinceVersion === "number") {
      qs.set("sinceVersion", String(filters.sinceVersion));
    }
    if (typeof filters.limit === "number") qs.set("limit", String(filters.limit));
    if (typeof filters.offset === "number") qs.set("offset", String(filters.offset));

    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<MerchantLedgerHistoryResponse>(
      `/api/khata/shops/${encodeURIComponent(shopId)}/ledger${suffix}`,
      { method: "GET" },
    );
  }

  async syncDelta(
    shopId: string,
    sinceVersion: number,
  ): Promise<KhataSyncDeltaResponse> {
    const qs = new URLSearchParams({
      shopId,
      sinceVersion: String(Math.max(0, Math.floor(sinceVersion))),
      surface: this.surface,
    });
    return this.request<KhataSyncDeltaResponse>(`/api/khata/sync?${qs.toString()}`, {
      method: "GET",
    });
  }

  async getConsumerLedgerHistory(
    filters: ConsumerHistoryFilters = {},
  ): Promise<ConsumerLedgerHistoryResponse> {
    const qs = new URLSearchParams();
    if (filters.customerPhone) qs.set("customerPhone", filters.customerPhone);
    if (filters.shopId) qs.set("shopId", filters.shopId);
    if (filters.type) qs.set("type", filters.type);
    if (typeof filters.limit === "number") qs.set("limit", String(filters.limit));
    if (typeof filters.offset === "number") qs.set("offset", String(filters.offset));

    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<ConsumerLedgerHistoryResponse>(
      `/api/khata/consumer/ledger${suffix}`,
      { method: "GET" },
    );
  }
}
