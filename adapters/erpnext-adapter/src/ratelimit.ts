// Token-bucket rate limiter keyed by tenant + client.
// In-memory: exact for one adapter copy, and used by the SQLite store. With the Postgres store the bucket is
// kept in the database instead (store-postgres.ts), so all copies share one limit (gap G1).

export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; last: number }>();
  private readonly capacity: number;
  private readonly refillPerSec: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(capacity: number, refillPerSec: number, opts: { maxKeys?: number; now?: () => number } = {}) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.maxKeys = opts.maxKeys ?? 10000;
    this.now = opts.now ?? (() => Date.now());
  }

  /** Take one token. Returns retryAfterSec > 0 when the caller must wait. */
  take(key: string): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) {
        // Drop the least recently inserted bucket so memory stays bounded.
        const first = this.buckets.keys().next().value;
        if (first !== undefined) this.buckets.delete(first);
      }
      b = { tokens: this.capacity, last: t };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.last) / 1000) * this.refillPerSec);
    b.last = t;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { allowed: true, remaining: Math.floor(b.tokens), retryAfterSec: 0 };
    }
    return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((1 - b.tokens) / this.refillPerSec)) };
  }
}
