import crypto from "crypto";
import fs from "fs";
import http from "http";
import path from "path";
import type { AddressInfo } from "net";
import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DecodedIdToken } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import { createTestApiApp, type ApiRouterDeps } from "../../server/apiRouter";
import type {
  AuthoritativeUserDoc,
  AuthVerificationDeps,
} from "../../server/security/authContext";
import {
  AUTHORITATIVE_PLAN_CATALOG,
  createFirestorePaymentPersistence,
  type StoredOrderRecord,
} from "../../server/security/payments";
import { reconcileGlobalMetrics } from "../../server/security/metricsReconciliation";
import { mapGlobalMetricsDoc } from "../../services/adapters/mappers";
import type { AuthSession, GlobalAdminMetrics } from "../../services/adapters/types";

// ============================================================================
// Realistic In-Memory Firestore Simulator (Transactions + Cursor Pagination)
// Enforces Firestore's read-before-write transaction invariant.
// ============================================================================

class FakeDocRef {
  constructor(
    public readonly collectionName: string,
    public readonly id: string,
    private readonly store: Map<string, Map<string, Record<string, unknown>>>,
  ) {}

  get path(): string {
    return `${this.collectionName}/${this.id}`;
  }

  private col(): Map<string, Record<string, unknown>> {
    let map = this.store.get(this.collectionName);
    if (!map) {
      map = new Map();
      this.store.set(this.collectionName, map);
    }
    return map;
  }

  async get() {
    const data = this.col().get(this.id);
    return {
      id: this.id,
      ref: this,
      exists: data !== undefined,
      data: () => (data ? { ...data } : undefined),
    };
  }

  async create(data: Record<string, unknown>) {
    const col = this.col();
    if (col.has(this.id)) {
      throw new Error(`Document ${this.path} already exists`);
    }
    col.set(this.id, { ...data });
  }

  async set(data: Record<string, unknown>, options?: { merge?: boolean }) {
    const col = this.col();
    if (options?.merge && col.has(this.id)) {
      col.set(this.id, { ...col.get(this.id)!, ...data });
    } else {
      col.set(this.id, { ...data });
    }
  }

  async update(patch: Record<string, unknown>) {
    const col = this.col();
    const existing = col.get(this.id);
    if (!existing) {
      throw new Error(`Document ${this.path} not found`);
    }
    col.set(this.id, { ...existing, ...patch });
  }
}

class FakeQuery {
  private filter: { field: string; value: unknown } | null = null;
  private limitCount: number | null = null;
  private orderedByDocId = false;
  private cursorAfterId: string | null = null;

  constructor(
    private readonly collectionName: string,
    private readonly store: Map<string, Map<string, Record<string, unknown>>>,
  ) {}

  where(field: string, _op: string, value: unknown): FakeQuery {
    const next = this.clone();
    next.filter = { field, value };
    return next;
  }

  orderBy(_field: unknown): FakeQuery {
    const next = this.clone();
    next.orderedByDocId = true;
    return next;
  }

  limit(n: number): FakeQuery {
    const next = this.clone();
    next.limitCount = n;
    return next;
  }

  startAfter(docSnap: { id: string }): FakeQuery {
    const next = this.clone();
    next.cursorAfterId = docSnap.id;
    return next;
  }

  private clone(): FakeQuery {
    const q = new FakeQuery(this.collectionName, this.store);
    q.filter = this.filter;
    q.limitCount = this.limitCount;
    q.orderedByDocId = this.orderedByDocId;
    q.cursorAfterId = this.cursorAfterId;
    return q;
  }

  async get() {
    const col = this.store.get(this.collectionName) ?? new Map<string, Record<string, unknown>>();
    let entries = Array.from(col.entries());

    if (this.orderedByDocId) {
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    }
    if (this.filter) {
      const { field, value } = this.filter;
      entries = entries.filter(([, data]) => data[field] === value);
    }
    if (this.cursorAfterId !== null) {
      entries = entries.filter(([id]) => id > this.cursorAfterId!);
    }
    if (this.limitCount !== null) {
      entries = entries.slice(0, this.limitCount);
    }

    const docs = entries.map(([id, data]) => ({
      id,
      ref: new FakeDocRef(this.collectionName, id, this.store),
      exists: true,
      data: () => ({ ...data }),
    }));

    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
    };
  }
}

function createFakeFirestore() {
  const store = new Map<string, Map<string, Record<string, unknown>>>();

  const db = {
    collection(name: string) {
      return {
        doc: (id: string) => new FakeDocRef(name, id, store),
        where: (field: string, op: string, value: unknown) =>
          new FakeQuery(name, store).where(field, op, value),
        orderBy: (field: unknown) => new FakeQuery(name, store).orderBy(field),
        limit: (n: number) => new FakeQuery(name, store).limit(n),
      };
    },
    batch() {
      const ops: Array<() => Promise<void>> = [];
      return {
        update(ref: FakeDocRef, patch: Record<string, unknown>) {
          ops.push(() => ref.update(patch));
        },
        set(ref: FakeDocRef, data: Record<string, unknown>, options?: { merge?: boolean }) {
          ops.push(() => ref.set(data, options));
        },
        async commit() {
          for (const op of ops) {
            await op();
          }
        },
      };
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      let hasWritten = false;
      const pendingWrites: Array<() => Promise<void>> = [];
      const tx = {
        async get(target: FakeDocRef | FakeQuery) {
          if (hasWritten) {
            throw new Error("Firestore transactions require all reads to be executed before all writes.");
          }
          return target.get();
        },
        update(ref: FakeDocRef, patch: Record<string, unknown>) {
          hasWritten = true;
          pendingWrites.push(() => ref.update(patch));
        },
        set(ref: FakeDocRef, data: Record<string, unknown>, options?: { merge?: boolean }) {
          hasWritten = true;
          pendingWrites.push(() => ref.set(data, options));
        },
      };
      const result = await fn(tx);
      for (const write of pendingWrites) {
        await write();
      }
      return result;
    },
  };

  const getDocData = (col: string, id: string) => store.get(col)?.get(id);
  const seedDoc = (col: string, id: string, data: Record<string, unknown>) => {
    let map = store.get(col);
    if (!map) {
      map = new Map();
      store.set(col, map);
    }
    map.set(id, { ...data });
  };

  return {
    db: db as unknown as Firestore,
    getDocData,
    seedDoc,
  };
}

// ============================================================================
// HTTP Test Harness Helpers
// ============================================================================

interface TestServerHandle {
  baseUrl: string;
  close: () => Promise<void>;
}

const activeServers: TestServerHandle[] = [];

async function startTestServer(deps: ApiRouterDeps): Promise<TestServerHandle> {
  const app = createTestApiApp(deps);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  const handle: TestServerHandle = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
  activeServers.push(handle);
  return handle;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

function signWebhook(body: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(body).digest("hex");
}

function buildAuthDeps(): AuthVerificationDeps {
  const nowSec = Math.floor(Date.now() / 1000);
  const tokens: Record<string, { uid: string; email: string }> = {
    tok_owner: { uid: "uid_owner", email: "owner@shop.in" },
    tok_super: { uid: "uid_super", email: "admin@dukaanmitra.in" },
  };
  const users: Record<string, AuthoritativeUserDoc> = {
    uid_owner: {
      uid: "uid_owner",
      email: "owner@shop.in",
      role: "owner",
      status: "active",
      shopId: "shop_1",
    },
    uid_super: {
      uid: "uid_super",
      email: "admin@dukaanmitra.in",
      role: "super_admin",
      status: "active",
      shopId: null,
    },
  };
  return {
    async verifyIdToken(idToken) {
      const entry = tokens[idToken];
      if (!entry) throw new Error("invalid token");
      return {
        uid: entry.uid,
        email: entry.email,
        auth_time: nowSec - 30,
        exp: nowSec + 3600,
      } as DecodedIdToken;
    },
    async loadUserProfile(uid) {
      return users[uid] ?? null;
    },
    auditSink: () => undefined,
  };
}

// ============================================================================
// Tests
// ============================================================================

describe("Transactional Webhook MRR Writes & Scheduled Reconciliation", () => {
  const webhookSecret = "whsec_mrr_reconciliation_test_secret";

  it("writes authoritative MRR to shops/{shopId} and atomically updates metrics/global on payment.captured, with idempotent replay", async () => {
    const fake = createFakeFirestore();
    fake.seedDoc("shops", "shop_1", {
      id: "shop_1",
      owner_id: "uid_owner",
      name: "Verma Kirana",
      phone: "9876543210",
      status: "trial",
      plan: "free",
      mrr: 0,
    });
    fake.seedDoc("metrics", "global", {
      id: "global",
      version: 1,
      mrr: 0,
      activeSubscriptions: 0,
      activeTrials: 1,
      churnedShops: 0,
      totalShops: 1,
      trialToPaidConversionRate: 0,
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    });

    const order: StoredOrderRecord = {
      id: "idem_order_basic_1",
      shopId: "shop_1",
      userId: "uid_owner",
      plan: "basic",
      amount: AUTHORITATIVE_PLAN_CATALOG.basic.amountInr,
      currency: "INR",
      razorpayOrderId: "order_rzp_basic_001",
      idempotencyKey: "idem_key_basic_001",
      status: "created",
      createdAt: new Date(),
    };
    fake.seedDoc("orders", order.id, order as unknown as Record<string, unknown>);

    const persistence = createFirestorePaymentPersistence(fake.db);
    const srv = await startTestServer({
      authDeps: buildAuthDeps(),
      paymentPersistence: persistence,
      webhookSecret,
      auditSink: () => undefined,
    });

    const payload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_rzp_basic_001",
            order_id: "order_rzp_basic_001",
            amount: 199900,
            notes: { shopId: "shop_1" },
          },
        },
      },
    });
    const sig = signWebhook(payload, webhookSecret);

    // 1. First webhook delivery activates shop & updates metrics/global atomically
    const res1 = await fetch(`${srv.baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-razorpay-signature": sig,
      },
      body: payload,
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({
      status: "ok",
      verified: true,
      alreadyPaid: false,
      event: "payment.captured",
    });

    const shopAfter1 = fake.getDocData("shops", "shop_1")!;
    expect(shopAfter1.status).toBe("active");
    expect(shopAfter1.plan).toBe("basic");
    expect(shopAfter1.mrr).toBe(1999);

    const metricsAfter1 = fake.getDocData("metrics", "global")!;
    expect(metricsAfter1.mrr).toBe(1999);
    expect(metricsAfter1.activeSubscriptions).toBe(1);
    expect(metricsAfter1.activeTrials).toBe(0);
    expect(metricsAfter1.churnedShops).toBe(0);
    expect(metricsAfter1.trialToPaidConversionRate).toBe(100);
    expect(metricsAfter1.updatedAt).toBeInstanceOf(Date);
    // Guardrail: no PII stored in metrics/global
    expect(metricsAfter1).not.toHaveProperty("phone");
    expect(metricsAfter1).not.toHaveProperty("email");
    expect(metricsAfter1).not.toHaveProperty("paymentMethod");

    // 2. Duplicate webhook replay returns alreadyPaid: true and makes zero mutations
    const res2 = await fetch(`${srv.baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-razorpay-signature": sig,
      },
      body: payload,
    });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toMatchObject({
      verified: true,
      alreadyPaid: true,
    });

    expect(fake.getDocData("shops", "shop_1")!.mrr).toBe(1999);
    expect(fake.getDocData("metrics", "global")!.mrr).toBe(1999);
    expect(fake.getDocData("metrics", "global")!.activeSubscriptions).toBe(1);

    // 3. Plan upgrade (basic 1999 -> pro 4999) adjusts MRR by exact delta (+3000) without double-counting activeSubscriptions
    const upgradeOrder: StoredOrderRecord = {
      id: "idem_order_pro_2",
      shopId: "shop_1",
      userId: "uid_owner",
      plan: "pro",
      amount: AUTHORITATIVE_PLAN_CATALOG.pro.amountInr,
      currency: "INR",
      razorpayOrderId: "order_rzp_pro_002",
      idempotencyKey: "idem_key_pro_002",
      status: "created",
      createdAt: new Date(),
    };
    fake.seedDoc("orders", upgradeOrder.id, upgradeOrder as unknown as Record<string, unknown>);

    const upgradePayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_rzp_pro_002",
            order_id: "order_rzp_pro_002",
            amount: 499900,
            notes: { shopId: "shop_1" },
          },
        },
      },
    });
    const resUpgrade = await fetch(`${srv.baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-razorpay-signature": signWebhook(upgradePayload, webhookSecret),
      },
      body: upgradePayload,
    });
    expect(resUpgrade.status).toBe(200);
    expect(fake.getDocData("shops", "shop_1")!.mrr).toBe(4999);
    expect(fake.getDocData("metrics", "global")!.mrr).toBe(4999);
    expect(fake.getDocData("metrics", "global")!.activeSubscriptions).toBe(1);
  });

  it("handles refund and cancellation webhooks by resetting shop MRR to 0 and decrementing metrics/global idempotently", async () => {
    const fake = createFakeFirestore();
    fake.seedDoc("shops", "shop_pro", {
      id: "shop_pro",
      owner_id: "uid_owner",
      name: "Patel Mart",
      status: "active",
      plan: "pro",
      mrr: 4999,
    });
    fake.seedDoc("shops", "shop_basic", {
      id: "shop_basic",
      owner_id: "uid_owner_2",
      name: "Singh Store",
      status: "active",
      plan: "basic",
      mrr: 1999,
    });
    fake.seedDoc("orders", "ord_pro_paid", {
      id: "ord_pro_paid",
      shopId: "shop_pro",
      userId: "uid_owner",
      plan: "pro",
      amount: 4999,
      currency: "INR",
      razorpayOrderId: "order_pro_paid",
      razorpayPaymentId: "pay_pro_paid",
      idempotencyKey: "idem_pro_paid",
      status: "paid",
      createdAt: new Date(),
    });
    fake.seedDoc("metrics", "global", {
      id: "global",
      version: 1,
      mrr: 6998,
      activeSubscriptions: 2,
      activeTrials: 0,
      churnedShops: 0,
      totalShops: 2,
      trialToPaidConversionRate: 100,
      updatedAt: new Date(),
    });

    const srv = await startTestServer({
      authDeps: buildAuthDeps(),
      paymentPersistence: createFirestorePaymentPersistence(fake.db),
      webhookSecret,
      auditSink: () => undefined,
    });

    // 1. Refund webhook for shop_pro
    const refundPayload = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: {
          entity: {
            id: "rfnd_001",
            payment_id: "pay_pro_paid",
            amount: 499900,
          },
        },
      },
    });
    const refundSig = signWebhook(refundPayload, webhookSecret);

    const r1 = await fetch(`${srv.baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": refundSig },
      body: refundPayload,
    });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ verified: true, alreadyProcessed: false });

    expect(fake.getDocData("shops", "shop_pro")!.status).toBe("cancelled");
    expect(fake.getDocData("shops", "shop_pro")!.mrr).toBe(0);
    expect(fake.getDocData("orders", "ord_pro_paid")!.status).toBe("refunded");
    expect(fake.getDocData("metrics", "global")!.mrr).toBe(1999);
    expect(fake.getDocData("metrics", "global")!.activeSubscriptions).toBe(1);
    expect(fake.getDocData("metrics", "global")!.churnedShops).toBe(1);
    expect(fake.getDocData("metrics", "global")!.trialToPaidConversionRate).toBe(50);

    // 2. Replay refund webhook -> idempotent, no double decrement
    const r2 = await fetch(`${srv.baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": refundSig },
      body: refundPayload,
    });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ verified: true, alreadyProcessed: true });
    expect(fake.getDocData("metrics", "global")!.mrr).toBe(1999);
    expect(fake.getDocData("metrics", "global")!.activeSubscriptions).toBe(1);
    expect(fake.getDocData("metrics", "global")!.churnedShops).toBe(1);

    // 3. Subscription cancellation webhook for shop_basic via notes.shopId
    const cancelPayload = JSON.stringify({
      event: "subscription.cancelled",
      payload: {
        subscription: {
          entity: {
            id: "sub_basic_001",
            notes: { shopId: "shop_basic" },
          },
        },
      },
    });
    const c1 = await fetch(`${srv.baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-razorpay-signature": signWebhook(cancelPayload, webhookSecret),
      },
      body: cancelPayload,
    });
    expect(c1.status).toBe(200);
    expect(await c1.json()).toMatchObject({ verified: true, alreadyProcessed: false });
    expect(fake.getDocData("shops", "shop_basic")!.status).toBe("cancelled");
    expect(fake.getDocData("shops", "shop_basic")!.mrr).toBe(0);
    expect(fake.getDocData("metrics", "global")!.mrr).toBe(0);
    expect(fake.getDocData("metrics", "global")!.activeSubscriptions).toBe(0);
    expect(fake.getDocData("metrics", "global")!.churnedShops).toBe(2);
  });

  it("reconciles >500 shop documents using cursor pagination, transitions expired subscriptions, and writes exact metrics/global", async () => {
    const fake = createFakeFirestore();
    const now = new Date("2026-06-15T12:00:00Z");
    const futurePaidTill = new Date("2026-07-15T12:00:00Z");
    const expiredPaidTill = new Date("2026-06-01T12:00:00Z");

    // Seed 650 shops:
    // - 200 active basic (1999)
    // - 100 active pro (4999)
    // - 10 active custom enterprise override (10000)
    // - 40 active BUT expired past paid_till -> must transition to cancelled & mrr: 0
    // - 200 trial (mrr: 0)
    // - 100 cancelled (mrr: 0)
    let idx = 0;
    const padId = (n: number) => `shop_${String(n).padStart(4, "0")}`;

    for (let i = 0; i < 200; i++, idx++) {
      fake.seedDoc("shops", padId(idx), {
        status: "active",
        plan: "basic",
        mrr: 1999,
        paid_till: futurePaidTill,
      });
    }
    for (let i = 0; i < 100; i++, idx++) {
      fake.seedDoc("shops", padId(idx), {
        status: "active",
        plan: "pro",
        mrr: 4999,
        paid_till: futurePaidTill,
      });
    }
    for (let i = 0; i < 10; i++, idx++) {
      fake.seedDoc("shops", padId(idx), {
        status: "active",
        plan: "enterprise",
        mrr: 10000,
        paid_till: futurePaidTill,
      });
    }
    for (let i = 0; i < 40; i++, idx++) {
      fake.seedDoc("shops", padId(idx), {
        status: "active",
        plan: "basic",
        mrr: 1999,
        paid_till: expiredPaidTill,
      });
    }
    for (let i = 0; i < 200; i++, idx++) {
      fake.seedDoc("shops", padId(idx), {
        status: "trial",
        plan: "free",
        mrr: 0,
      });
    }
    for (let i = 0; i < 100; i++, idx++) {
      fake.seedDoc("shops", padId(idx), {
        status: "cancelled",
        plan: "basic",
        mrr: 0,
      });
    }

    const result = await reconcileGlobalMetrics({
      db: fake.db,
      pageSize: 200,
      now,
    });

    const expectedMrr = 200 * 1999 + 100 * 4999 + 10 * 10000; // 399800 + 499900 + 100000 = 999700
    expect(result.shopsProcessed).toBe(650);
    expect(result.pagesProcessed).toBe(4); // 200 + 200 + 200 + 50
    expect(result.expiredShopsTransitioned).toBe(40);
    expect(result.mrr).toBe(expectedMrr);
    expect(result.activeSubscriptions).toBe(310);
    expect(result.activeTrials).toBe(200);
    expect(result.churnedShops).toBe(140);
    expect(result.totalShops).toBe(650);
    expect(result.trialToPaidConversionRate).toBe(Number(((310 / 650) * 100).toFixed(2)));

    // Verify expired shop document was actually transitioned
    const expiredShop = fake.getDocData("shops", padId(310))!;
    expect(expiredShop.status).toBe("cancelled");
    expect(expiredShop.mrr).toBe(0);

    // Verify metrics/global document maps cleanly via adapter mapper
    const rawGlobal = fake.getDocData("metrics", "global")!;
    const mapped = mapGlobalMetricsDoc("global", rawGlobal);
    expect(mapped.mrr).toBe(expectedMrr);
    expect(mapped.activeSubscriptions).toBe(310);
    expect(mapped.lastReconciledAtMs).toBe(now.getTime());
  });

  it("protects /api/cron/reconcile-metrics with CRON_SECRET and /api/admin/reconcile-metrics with platform admin auth", async () => {
    const fake = createFakeFirestore();
    fake.seedDoc("shops", "shop_1", {
      status: "active",
      plan: "pro",
      mrr: 4999,
    });

    const srv = await startTestServer({
      authDeps: buildAuthDeps(),
      cronSecret: "cron_secret_test_value_123",
      reconcileMetrics: () => reconcileGlobalMetrics({ db: fake.db }),
      auditSink: () => undefined,
    });

    // Cron without secret -> 401
    const cronUnauth = await fetch(`${srv.baseUrl}/api/cron/reconcile-metrics`);
    expect(cronUnauth.status).toBe(401);

    // Cron with wrong secret -> 401
    const cronBad = await fetch(`${srv.baseUrl}/api/cron/reconcile-metrics`, {
      headers: { Authorization: "Bearer wrong_secret" },
    });
    expect(cronBad.status).toBe(401);

    // Cron with valid secret -> 200
    const cronOk = await fetch(`${srv.baseUrl}/api/cron/reconcile-metrics`, {
      headers: { Authorization: "Bearer cron_secret_test_value_123" },
    });
    expect(cronOk.status).toBe(200);
    expect(await cronOk.json()).toMatchObject({ success: true, mrr: 4999, shopsProcessed: 1 });

    // Admin reconcile unauthenticated -> 401
    const adminUnauth = await fetch(`${srv.baseUrl}/api/admin/reconcile-metrics`, {
      method: "POST",
    });
    expect(adminUnauth.status).toBe(401);

    // Admin reconcile as shop owner -> 403
    const adminForbidden = await fetch(`${srv.baseUrl}/api/admin/reconcile-metrics`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_owner" },
    });
    expect(adminForbidden.status).toBe(403);

    // Admin reconcile as super_admin -> 200
    const adminOk = await fetch(`${srv.baseUrl}/api/admin/reconcile-metrics`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_super" },
    });
    expect(adminOk.status).toBe(200);
    expect(await adminOk.json()).toMatchObject({ success: true, mrr: 4999 });
  });

  it("preserves Firestore security rules blocking client writes to metrics/global and client writes to shops/{shopId}.mrr", () => {
    for (const relPath of ["firestore.rules", "apps/dukaan-in-next/firestore.rules"]) {
      const rules = fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
      // Metrics collection strictly read-only for clients
      expect(rules).toMatch(
        /match \/metrics\/\{docId=\*\*\}\s*\{\s*allow read:\s*if isSuperAdmin\(\) \|\| isSalesRep\(\) \|\| isFinance\(\);\s*allow write:\s*if false;\s*\}/,
      );
      // Shop client update strictly forbids mrr, plan, status
      expect(rules).toMatch(
        /function isValidShopClientUpdate\(\)[\s\S]*?!diff\.affectedKeys\(\)\.hasAny\(\[[\s\S]*?'plan',\s*'status',\s*'mrr'/,
      );
    }
  });
});

// ============================================================================
// AdminDashboard Telemetry Rendering Verification
// ============================================================================

const mockGetGlobalMetrics = vi.fn<() => Promise<GlobalAdminMetrics | null>>();
const mockSubscribePlatformShops = vi.fn();

vi.mock("../../services/adapters/adminAdapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/adapters/adminAdapter")>();
  return {
    ...actual,
    getGlobalMetrics: (...args: unknown[]) => mockGetGlobalMetrics(...(args as [])),
    subscribePlatformShops: (...args: unknown[]) => mockSubscribePlatformShops(...args),
  };
});

describe("AdminDashboard Live MRR Telemetry Display", () => {
  const adminSession: AuthSession = {
    uid: "uid_super",
    email: "admin@dukaanmitra.in",
    role: "super_admin",
    legacyRole: "superadmin",
    status: "active",
    shopId: null,
    authTimeMs: Date.now() - 10_000,
    sessionRevokedAtMs: null,
    canManageShop: false,
    canAccessAdmin: true,
  };

  it("renders live MRR from metrics/global and explicit Unavailable state when uninitialized", async () => {
    const { AdminDashboard } = await import("../../components/AdminDashboard");

    // Case 1: metrics/global is populated
    mockGetGlobalMetrics.mockResolvedValueOnce({
      id: "global",
      version: 1,
      mrr: 6998,
      activeSubscriptions: 2,
      activeTrials: 1,
      churnedShops: 0,
      totalShops: 3,
      trialToPaidConversionRate: 66.7,
      updatedAtMs: Date.parse("2026-06-15T12:00:00Z"),
      lastReconciledAtMs: Date.parse("2026-06-15T12:00:00Z"),
    });
    mockSubscribePlatformShops.mockImplementationOnce((_session, callbacks) => {
      callbacks.onData([]);
      return () => {};
    });

    const { unmount } = render(React.createElement(AdminDashboard, { session: adminSession }));
    await waitFor(() => {
      expect(screen.getByText("₹6,998")).toBeTruthy();
      expect(screen.getByText("66.7%")).toBeTruthy();
    });
    unmount();

    // Case 2: metrics/global is uninitialized (null) -> explicit Unavailable state (no silent ₹0)
    mockGetGlobalMetrics.mockResolvedValueOnce(null);
    mockSubscribePlatformShops.mockImplementationOnce((_session, callbacks) => {
      callbacks.onData([]);
      return () => {};
    });

    render(React.createElement(AdminDashboard, { session: adminSession }));
    await waitFor(() => {
      expect(screen.getByText("Unavailable")).toBeTruthy();
      expect(screen.getByText(/Global telemetry not yet initialized/i)).toBeTruthy();
    });
  });
});
