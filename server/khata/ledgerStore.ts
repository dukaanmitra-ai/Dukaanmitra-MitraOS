import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { LedgerSource, MvpRole } from "../../services/adapters/types";
import {
  mapKhataTypeToWire,
  type ConsumerLedgerHistoryResponse,
  type DurableKhataEntry,
  type KhataCustomerSummary,
  type KhataEntryCreateResponse,
  type KhataSurface,
  type KhataSyncDeltaResponse,
  type KhataTransactionType,
  type MerchantLedgerHistoryResponse,
  type NormalizedKhataEntryCreateRequest,
} from "../../services/khata/khataContract";
import { normalizeIndianPhone } from "./hinglishParser";
import { ServerSecurityError } from "../security/firebaseAdmin";

interface PersistedIdempotencyRecord {
  idempotencyKey: string;
  shopId: string;
  payloadHash: string;
  entryId: string;
  createdAtMs: number;
}

interface PersistedLedgerSnapshot {
  schemaVersion: 1;
  shopSyncVersions: Record<string, number>;
  entries: DurableKhataEntry[];
  customers: Record<string, KhataCustomerSummary>;
  idempotencyRecords: Record<string, PersistedIdempotencyRecord>;
}

export interface MerchantLedgerQuery {
  customerPhone?: string;
  type?: KhataTransactionType;
  surface?: KhataSurface;
  fromMs?: number;
  toMs?: number;
  search?: string;
  sinceVersion?: number;
  limit?: number;
  offset?: number;
}

export interface ConsumerLedgerQuery {
  shopId?: string;
  type?: KhataTransactionType;
  fromMs?: number;
  toMs?: number;
  limit?: number;
  offset?: number;
}

function defaultSnapshot(): PersistedLedgerSnapshot {
  return {
    schemaVersion: 1,
    shopSyncVersions: {},
    entries: [],
    customers: {},
    idempotencyRecords: {},
  };
}

function customerKey(shopId: string, customerPhone: string): string {
  return `${shopId}::${customerPhone}`;
}

function idempotencyRecordKey(shopId: string, idempotencyKey: string): string {
  return `${shopId}::${idempotencyKey}`;
}

function computePayloadHash(input: {
  shopId: string;
  customerPhone: string;
  amount: number;
  type: KhataTransactionType;
  items: string;
}): string {
  const canonical = JSON.stringify({
    shopId: input.shopId,
    customerPhone: input.customerPhone,
    amount: Math.round(input.amount * 100) / 100,
    type: input.type,
    items: input.items.trim().toLowerCase(),
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * Durable, append-only Historical Khata Ledger Store.
 *
 * - Persists all ledger entries, customer running balances, idempotency records,
 *   and per-shop monotonic `syncVersion` counters atomically to disk (temp file + rename)
 *   so historical records survive process restarts without external DB dependencies.
 * - Supports `:memory:` mode for isolated unit tests.
 * - Strictly append-only: mutations/deletes of historical entries are forbidden.
 */
export class DurableKhataLedgerStore {
  private readonly filePath: string | null;
  private state: PersistedLedgerSnapshot;

  constructor(storagePath?: string) {
    if (storagePath === ":memory:") {
      this.filePath = null;
    } else {
      this.filePath =
        storagePath ??
        process.env.KHATA_LEDGER_STORE_PATH ??
        path.join(process.cwd(), "data", "khata-ledger-store.json");
    }
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): PersistedLedgerSnapshot {
    if (!this.filePath) {
      return defaultSnapshot();
    }
    try {
      if (!fs.existsSync(this.filePath)) {
        return defaultSnapshot();
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) return defaultSnapshot();
      const parsed = JSON.parse(raw) as Partial<PersistedLedgerSnapshot>;
      return {
        schemaVersion: 1,
        shopSyncVersions: parsed.shopSyncVersions ?? {},
        entries: Array.isArray(parsed.entries) ? parsed.entries : [],
        customers: parsed.customers ?? {},
        idempotencyRecords: parsed.idempotencyRecords ?? {},
      };
    } catch {
      return defaultSnapshot();
    }
  }

  private flushToDisk(): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  /**
   * Appends a new immutable khata entry idempotently and updates the customer's
   * durable running balance + shop syncVersion atomically.
   */
  appendEntry(params: {
    input: NormalizedKhataEntryCreateRequest;
    idempotencyKeyHeader?: string;
    actorId: string;
    actorRole: MvpRole;
    nowMs?: number;
  }): KhataEntryCreateResponse {
    const { input, actorId, actorRole } = params;
    const normalizedPhone = normalizeIndianPhone(input.customerPhone);
    if (!normalizedPhone) {
      throw new ServerSecurityError(
        400,
        "INVALID_CUSTOMER_PHONE",
        "Customer phone must be a valid 10-digit Indian mobile number.",
      );
    }

    const amount = Math.round(input.amount * 100) / 100;
    const items = (input.items ?? (input.type === "payment" ? "Payment" : "Saman")).trim() || "Saman";
    const idempotencyKey = (
      params.idempotencyKeyHeader?.trim() ||
      input.idempotencyKey?.trim() ||
      `auto_${crypto.randomUUID()}`
    ).slice(0, 128);

    const payloadHash = computePayloadHash({
      shopId: input.shopId,
      customerPhone: normalizedPhone,
      amount,
      type: input.type,
      items,
    });

    const idemKey = idempotencyRecordKey(input.shopId, idempotencyKey);
    const existingRecord = this.state.idempotencyRecords[idemKey];
    if (existingRecord) {
      if (existingRecord.payloadHash !== payloadHash) {
        throw new ServerSecurityError(
          409,
          "IDEMPOTENCY_KEY_CONFLICT",
          "Idempotency-Key was already used with a different khata entry payload.",
        );
      }
      const existingEntry = this.state.entries.find((e) => e.id === existingRecord.entryId);
      const existingCustomer = this.state.customers[customerKey(input.shopId, normalizedPhone)];
      if (existingEntry && existingCustomer) {
        return {
          ok: true,
          idempotentReplay: true,
          entry: existingEntry,
          customerSummary: existingCustomer,
          syncVersion: this.state.shopSyncVersions[input.shopId] ?? existingEntry.syncVersion,
        };
      }
    }

    const nowMs = params.nowMs ?? Date.now();
    const nextSyncVersion = (this.state.shopSyncVersions[input.shopId] ?? 0) + 1;
    const shopEntriesCount = this.state.entries.filter((e) => e.shopId === input.shopId).length;
    const sequenceNumber = shopEntriesCount + 1;

    const cKey = customerKey(input.shopId, normalizedPhone);
    const prevCustomer = this.state.customers[cKey];
    const resolvedCustomerName =
      input.customerName?.trim() ||
      prevCustomer?.customerName ||
      `Grahak ${normalizedPhone.slice(-4)}`;

    const balanceDelta = input.type === "udhaar" ? amount : -amount;
    const nextBalance = Math.round(((prevCustomer?.balance ?? 0) + balanceDelta) * 100) / 100;

    const nextCustomer: KhataCustomerSummary = {
      shopId: input.shopId,
      customerPhone: normalizedPhone,
      customerName: resolvedCustomerName,
      balance: nextBalance,
      totalUdhaar:
        Math.round(
          ((prevCustomer?.totalUdhaar ?? 0) + (input.type === "udhaar" ? amount : 0)) * 100,
        ) / 100,
      totalPayment:
        Math.round(
          ((prevCustomer?.totalPayment ?? 0) + (input.type === "payment" ? amount : 0)) * 100,
        ) / 100,
      entryCount: (prevCustomer?.entryCount ?? 0) + 1,
      lastEntryAtMs: nowMs,
    };

    const surface: KhataSurface = input.surface ?? "studio_web";
    const source: LedgerSource = input.source ?? surface;
    const entryId = `kh_${crypto.randomBytes(8).toString("hex")}`;
    const correlationId = input.correlationId?.trim() || `corr_${crypto.randomBytes(6).toString("hex")}`;

    const entry: DurableKhataEntry = {
      id: entryId,
      shopId: input.shopId,
      sequenceNumber,
      syncVersion: nextSyncVersion,
      customerPhone: normalizedPhone,
      customerName: resolvedCustomerName,
      amount,
      items,
      type: input.type,
      wireType: mapKhataTypeToWire(input.type),
      surface,
      source,
      rawText: input.rawText,
      parseConfidence: input.parseConfidence,
      runningBalanceAfter: nextBalance,
      idempotencyKey,
      correlationId,
      actorId,
      actorRole,
      createdAtMs: nowMs,
    };

    this.state.shopSyncVersions[input.shopId] = nextSyncVersion;
    this.state.entries.push(entry);
    this.state.customers[cKey] = nextCustomer;
    this.state.idempotencyRecords[idemKey] = {
      idempotencyKey,
      shopId: input.shopId,
      payloadHash,
      entryId,
      createdAtMs: nowMs,
    };

    this.flushToDisk();

    return {
      ok: true,
      idempotentReplay: false,
      entry,
      customerSummary: nextCustomer,
      syncVersion: nextSyncVersion,
    };
  }

  /**
   * Queries durable historical ledger entries for a merchant shop.
   */
  listShopLedger(
    shopId: string,
    query: MerchantLedgerQuery = {},
  ): MerchantLedgerHistoryResponse {
    const normalizedFilterPhone = query.customerPhone
      ? normalizeIndianPhone(query.customerPhone)
      : null;
    const searchLower = query.search?.trim().toLowerCase() ?? "";

    const filtered = this.state.entries
      .filter((e) => e.shopId === shopId)
      .filter((e) => (normalizedFilterPhone ? e.customerPhone === normalizedFilterPhone : true))
      .filter((e) => (query.type ? e.type === query.type : true))
      .filter((e) => (query.surface ? e.surface === query.surface : true))
      .filter((e) => (typeof query.fromMs === "number" ? e.createdAtMs >= query.fromMs : true))
      .filter((e) => (typeof query.toMs === "number" ? e.createdAtMs <= query.toMs : true))
      .filter((e) =>
        typeof query.sinceVersion === "number" ? e.syncVersion > query.sinceVersion : true,
      )
      .filter((e) => {
        if (!searchLower) return true;
        return (
          e.customerName.toLowerCase().includes(searchLower) ||
          e.customerPhone.includes(searchLower) ||
          e.items.toLowerCase().includes(searchLower) ||
          (e.rawText?.toLowerCase().includes(searchLower) ?? false)
        );
      })
      .sort((a, b) => b.createdAtMs - a.createdAtMs || b.sequenceNumber - a.sequenceNumber);

    const offset = Math.max(0, query.offset ?? 0);
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    const page = filtered.slice(offset, offset + limit);

    const shopCustomers = Object.values(this.state.customers)
      .filter((c) => c.shopId === shopId)
      .sort((a, b) => b.balance - a.balance || b.lastEntryAtMs - a.lastEntryAtMs);

    const totalOutstandingUdhaar =
      Math.round(
        shopCustomers.reduce((sum, c) => sum + (c.balance > 0 ? c.balance : 0), 0) * 100,
      ) / 100;
    const totalRecordedUdhaar =
      Math.round(shopCustomers.reduce((sum, c) => sum + c.totalUdhaar, 0) * 100) / 100;
    const totalRecoveredPayments =
      Math.round(shopCustomers.reduce((sum, c) => sum + c.totalPayment, 0) * 100) / 100;

    return {
      ok: true,
      shopId,
      entries: page,
      customers: shopCustomers,
      totalCount: filtered.length,
      hasMore: offset + limit < filtered.length,
      syncVersion: this.state.shopSyncVersions[shopId] ?? 0,
      summary: {
        totalOutstandingUdhaar,
        totalRecordedUdhaar,
        totalRecoveredPayments,
        customerCount: shopCustomers.length,
      },
    };
  }

  /**
   * Queries durable historical ledger entries scoped strictly to a single consumer's verified phone
   * across all shops where they have khata history.
   */
  listConsumerLedger(
    consumerPhone: string,
    query: ConsumerLedgerQuery = {},
  ): ConsumerLedgerHistoryResponse {
    const normalizedPhone = normalizeIndianPhone(consumerPhone);
    if (!normalizedPhone) {
      throw new ServerSecurityError(
        400,
        "INVALID_CUSTOMER_PHONE",
        "A valid 10-digit consumer phone number is required.",
      );
    }

    const filtered = this.state.entries
      .filter((e) => e.customerPhone === normalizedPhone)
      .filter((e) => (query.shopId ? e.shopId === query.shopId : true))
      .filter((e) => (query.type ? e.type === query.type : true))
      .filter((e) => (typeof query.fromMs === "number" ? e.createdAtMs >= query.fromMs : true))
      .filter((e) => (typeof query.toMs === "number" ? e.createdAtMs <= query.toMs : true))
      .sort((a, b) => b.createdAtMs - a.createdAtMs || b.sequenceNumber - a.sequenceNumber);

    const offset = Math.max(0, query.offset ?? 0);
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    const page = filtered.slice(offset, offset + limit);

    const shopBalances = Object.values(this.state.customers)
      .filter((c) => c.customerPhone === normalizedPhone)
      .filter((c) => (query.shopId ? c.shopId === query.shopId : true))
      .map((c) => ({
        shopId: c.shopId,
        balance: c.balance,
        totalUdhaar: c.totalUdhaar,
        totalPayment: c.totalPayment,
        entryCount: c.entryCount,
        lastEntryAtMs: c.lastEntryAtMs,
      }))
      .sort((a, b) => b.lastEntryAtMs - a.lastEntryAtMs);

    const totalOutstandingBalance =
      Math.round(shopBalances.reduce((sum, s) => sum + s.balance, 0) * 100) / 100;

    return {
      ok: true,
      consumerPhone: normalizedPhone,
      entries: page,
      shopBalances,
      totalCount: filtered.length,
      hasMore: offset + limit < filtered.length,
      totalOutstandingBalance,
    };
  }

  /**
   * Incremental cross-surface delta sync for Studio OS web, Desktop (.exe), and Consumer App.
   */
  getSyncDelta(
    shopId: string,
    sinceVersion: number,
    surface: KhataSurface,
  ): KhataSyncDeltaResponse {
    const safeSince = Number.isFinite(sinceVersion) && sinceVersion >= 0 ? Math.floor(sinceVersion) : 0;
    const deltaEntries = this.state.entries
      .filter((e) => e.shopId === shopId && e.syncVersion > safeSince)
      .sort((a, b) => a.syncVersion - b.syncVersion);

    const shopCustomers = Object.values(this.state.customers)
      .filter((c) => c.shopId === shopId)
      .sort((a, b) => b.balance - a.balance);

    return {
      ok: true,
      shopId,
      surface,
      sinceVersion: safeSince,
      latestSyncVersion: this.state.shopSyncVersions[shopId] ?? 0,
      entries: deltaEntries,
      customers: shopCustomers,
    };
  }
}
