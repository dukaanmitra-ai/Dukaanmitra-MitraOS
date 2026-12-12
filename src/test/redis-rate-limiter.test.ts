import { describe, expect, it } from "vitest";
import {
  createDefaultRateLimiter,
  InMemoryRateLimiter,
  RedisRateLimiter,
  type RedisRateLimitClient,
} from "../../server/security/guards";

class FakeSortedSetRedis implements RedisRateLimitClient {
  private readonly store = new Map<string, Map<string, number>>();

  async zremrangebyscore(key: string, _min: number | string, max: number | string): Promise<number> {
    const zset = this.store.get(key);
    if (!zset) return 0;
    const maxNum = Number(max);
    let removed = 0;
    for (const [member, score] of zset.entries()) {
      if (score <= maxNum) {
        zset.delete(member);
        removed += 1;
      }
    }
    return removed;
  }

  async zcard(key: string): Promise<number> {
    return this.store.get(key)?.size ?? 0;
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    let zset = this.store.get(key);
    if (!zset) {
      zset = new Map();
      this.store.set(key, zset);
    }
    zset.set(member, score);
    return 1;
  }

  async pexpire(_key: string, _ms: number): Promise<number> {
    return 1;
  }

  async zrange(key: string, start: number, stop: number, withScores?: "WITHSCORES"): Promise<string[]> {
    const zset = this.store.get(key);
    if (!zset) return [];
    const sorted = Array.from(zset.entries()).sort((a, b) => a[1] - b[1]);
    const slice = sorted.slice(start, stop + 1);
    const out: string[] = [];
    for (const [member, score] of slice) {
      out.push(member);
      if (withScores === "WITHSCORES") {
        out.push(String(score));
      }
    }
    return out;
  }
}

describe("Shared Redis Sliding-Window Rate Limiter", () => {
  it("enforces consistent per-tenant quotas across multiple concurrent replicas", async () => {
    const sharedRedis = new FakeSortedSetRedis();
    const replicaA = new RedisRateLimiter(sharedRedis, "test:rl");
    const replicaB = new RedisRateLimiter(sharedRedis, "test:rl");

    const t0 = 1_700_000_000_000;
    const r1 = await replicaA.check("tenant_1:ai_chat", 3, 60_000, t0);
    const r2 = await replicaB.check("tenant_1:ai_chat", 3, 60_000, t0 + 100);
    const r3 = await replicaA.check("tenant_1:ai_chat", 3, 60_000, t0 + 200);
    const r4 = await replicaB.check("tenant_1:ai_chat", 3, 60_000, t0 + 300);

    expect(r1.allowed).toBe(true);
    expect(r1.remaining).toBe(2);
    expect(r2.allowed).toBe(true);
    expect(r2.remaining).toBe(1);
    expect(r3.allowed).toBe(true);
    expect(r3.remaining).toBe(0);
    expect(r4.allowed).toBe(false);
    expect(r4.remaining).toBe(0);
    expect(r4.retryAfterSeconds).toBeGreaterThanOrEqual(59);

    // After sliding window expires, requests are allowed again
    const r5 = await replicaB.check("tenant_1:ai_chat", 3, 60_000, t0 + 60_001);
    expect(r5.allowed).toBe(true);
  });

  it("fails fast in production when REDIS_URL is missing or set to memory", () => {
    expect(() => createDefaultRateLimiter("", "production")).toThrow(/REDIS_URL/);
    expect(() => createDefaultRateLimiter("memory", "production")).toThrow(/REDIS_URL/);
    expect(createDefaultRateLimiter("", "development")).toBeInstanceOf(InMemoryRateLimiter);
  });
});
