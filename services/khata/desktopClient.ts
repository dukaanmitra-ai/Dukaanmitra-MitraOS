import {
  KhataClient,
  KhataClientError,
  type KhataClientOptions,
} from "./khataClient";
import type {
  DurableKhataEntry,
  KhataCustomerSummary,
  KhataEntryCreateRequest,
  KhataEntryCreateResponse,
  KhataParsePreview,
} from "./khataContract";

export interface DesktopStorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface QueuedDesktopKhataEntry {
  idempotencyKey: string;
  queuedAtMs: number;
  payload: Omit<KhataEntryCreateRequest, "surface">;
}

export interface DesktopLocalLedgerState {
  shopId: string;
  lastSyncVersion: number;
  entries: DurableKhataEntry[];
  customers: KhataCustomerSummary[];
  pendingQueue: QueuedDesktopKhataEntry[];
}

export interface DesktopFlushResult {
  flushed: KhataEntryCreateResponse[];
  remainingQueueCount: number;
  errors: Array<{ idempotencyKey: string; code: string; message: string }>;
}

const MEMORY_FALLBACK = new Map<string, string>();

const defaultStorage: DesktopStorageAdapter = {
  getItem(key: string) {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage.getItem(key);
    }
    return MEMORY_FALLBACK.get(key) ?? null;
  },
  setItem(key: string, value: string) {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(key, value);
      return;
    }
    MEMORY_FALLBACK.set(key, value);
  },
};

/**
 * Desktop (.exe) Client Khata & Historical Ledger Sync Bridge.
 *
 * Provides:
 * - Unified `desktop_exe` surface identity against DukaanMitra OS APIs
 * - Offline-safe idempotent write queue (survives restarts via local storage)
 * - Automatic delta synchronization (`sinceVersion`) with Studio OS web and Consumer App
 */
export class DesktopKhataClient {
  private readonly client: KhataClient;
  private readonly storage: DesktopStorageAdapter;
  private readonly storageKey: string;
  private state: DesktopLocalLedgerState;

  constructor(
    shopId: string,
    options: Omit<KhataClientOptions, "surface"> & {
      storage?: DesktopStorageAdapter;
    },
  ) {
    this.client = new KhataClient({
      ...options,
      surface: "desktop_exe",
    });
    this.storage = options.storage ?? defaultStorage;
    this.storageKey = `dukaanmitra_desktop_khata_${shopId}`;
    this.state = this.loadState(shopId);
  }

  private loadState(shopId: string): DesktopLocalLedgerState {
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) {
        return {
          shopId,
          lastSyncVersion: 0,
          entries: [],
          customers: [],
          pendingQueue: [],
        };
      }
      const parsed = JSON.parse(raw) as Partial<DesktopLocalLedgerState>;
      return {
        shopId,
        lastSyncVersion: typeof parsed.lastSyncVersion === "number" ? parsed.lastSyncVersion : 0,
        entries: Array.isArray(parsed.entries) ? parsed.entries : [],
        customers: Array.isArray(parsed.customers) ? parsed.customers : [],
        pendingQueue: Array.isArray(parsed.pendingQueue) ? parsed.pendingQueue : [],
      };
    } catch {
      return {
        shopId,
        lastSyncVersion: 0,
        entries: [],
        customers: [],
        pendingQueue: [],
      };
    }
  }

  private saveState(): void {
    this.storage.setItem(this.storageKey, JSON.stringify(this.state));
  }

  getLocalSnapshot(): DesktopLocalLedgerState {
    return {
      ...this.state,
      entries: [...this.state.entries],
      customers: [...this.state.customers],
      pendingQueue: [...this.state.pendingQueue],
    };
  }

  async parseHinglish(rawText: string): Promise<KhataParsePreview> {
    return this.client.parseHinglishKhata({
      shopId: this.state.shopId,
      rawText,
    });
  }

  /**
   * Submits a confirmed khata entry immediately when online, or queues it locally
   * with a stable Idempotency-Key when offline / encountering transient network errors.
   */
  async submitOrQueueEntry(
    payload: Omit<KhataEntryCreateRequest, "surface">,
    options?: { idempotencyKey?: string; offlineMode?: boolean },
  ): Promise<
    | { status: "synced"; response: KhataEntryCreateResponse }
    | { status: "queued_offline"; idempotencyKey: string }
  > {
    const idempotencyKey =
      options?.idempotencyKey ??
      payload.idempotencyKey ??
      `desk_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

    const normalizedPayload: Omit<KhataEntryCreateRequest, "surface"> = {
      ...payload,
      idempotencyKey,
    };

    if (options?.offlineMode) {
      this.enqueuePending(idempotencyKey, normalizedPayload);
      return { status: "queued_offline", idempotencyKey };
    }

    try {
      const response = await this.client.createEntry(normalizedPayload, {
        idempotencyKey,
      });
      this.mergeSyncedEntry(response.entry, response.customerSummary, response.syncVersion);
      return { status: "synced", response };
    } catch (error) {
      // Only queue on transport/5xx errors; surface 4xx validation/RBAC/conflict errors immediately
      if (error instanceof KhataClientError && error.statusCode >= 400 && error.statusCode < 500) {
        throw error;
      }
      this.enqueuePending(idempotencyKey, normalizedPayload);
      return { status: "queued_offline", idempotencyKey };
    }
  }

  private enqueuePending(
    idempotencyKey: string,
    payload: Omit<KhataEntryCreateRequest, "surface">,
  ): void {
    if (!this.state.pendingQueue.some((item) => item.idempotencyKey === idempotencyKey)) {
      this.state.pendingQueue.push({
        idempotencyKey,
        queuedAtMs: Date.now(),
        payload,
      });
      this.saveState();
    }
  }

  private mergeSyncedEntry(
    entry: DurableKhataEntry,
    customer: KhataCustomerSummary,
    syncVersion: number,
  ): void {
    if (!this.state.entries.some((e) => e.id === entry.id)) {
      this.state.entries.unshift(entry);
    }
    const idx = this.state.customers.findIndex(
      (c) => c.customerPhone === customer.customerPhone,
    );
    if (idx >= 0) {
      this.state.customers[idx] = customer;
    } else {
      this.state.customers.push(customer);
    }
    // Only advance lastSyncVersion when contiguous with our synced cursor;
    // if syncVersion > lastSyncVersion + 1, other surfaces wrote entries in between
    // and syncFromServer() must still pull that gap.
    if (syncVersion === this.state.lastSyncVersion + 1) {
      this.state.lastSyncVersion = syncVersion;
    }
    this.saveState();
  }

  /**
   * Flushes queued offline entries idempotently in FIFO order when connectivity returns.
   */
  async flushOfflineQueue(): Promise<DesktopFlushResult> {
    const flushed: KhataEntryCreateResponse[] = [];
    const remaining: QueuedDesktopKhataEntry[] = [];
    const errors: Array<{ idempotencyKey: string; code: string; message: string }> = [];

    for (const item of this.state.pendingQueue) {
      try {
        const res = await this.client.createEntry(item.payload, {
          idempotencyKey: item.idempotencyKey,
        });
        this.mergeSyncedEntry(res.entry, res.customerSummary, res.syncVersion);
        flushed.push(res);
      } catch (err) {
        if (err instanceof KhataClientError) {
          errors.push({
            idempotencyKey: item.idempotencyKey,
            code: err.code,
            message: err.message,
          });
          if (err.statusCode >= 500) {
            remaining.push(item);
          }
        } else {
          remaining.push(item);
          errors.push({
            idempotencyKey: item.idempotencyKey,
            code: "NETWORK_ERROR",
            message: err instanceof Error ? err.message : "Network error during sync.",
          });
        }
      }
    }

    this.state.pendingQueue = remaining;
    this.saveState();

    return {
      flushed,
      remainingQueueCount: remaining.length,
      errors,
    };
  }

  /**
   * Pulls incremental historical ledger deltas created on Studio OS Web, WhatsApp, or API.
   */
  async syncFromServer(): Promise<DesktopLocalLedgerState> {
    const delta = await this.client.syncDelta(
      this.state.shopId,
      this.state.lastSyncVersion,
    );

    const existingIds = new Set(this.state.entries.map((e) => e.id));
    for (const entry of delta.entries) {
      if (!existingIds.has(entry.id)) {
        this.state.entries.push(entry);
        existingIds.add(entry.id);
      }
    }
    this.state.entries.sort(
      (a, b) => b.createdAtMs - a.createdAtMs || b.sequenceNumber - a.sequenceNumber,
    );
    this.state.customers = delta.customers;
    this.state.lastSyncVersion = Math.max(
      this.state.lastSyncVersion,
      delta.latestSyncVersion,
    );
    this.saveState();

    return this.getLocalSnapshot();
  }
}
