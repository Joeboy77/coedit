export interface RateLimit {
  readonly capacity: number;
  readonly refillPerMinute: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export const MAX_TRACKED_KEYS = 100_000;

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: RateLimit,
    private readonly now: () => number = Date.now,
  ) {}

  take(key: string): boolean {
    const now = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.limit.capacity, updatedAt: now };
    const refilled = ((now - bucket.updatedAt) / 60_000) * this.limit.refillPerMinute;
    bucket.tokens = Math.min(this.limit.capacity, bucket.tokens + refilled);
    bucket.updatedAt = now;
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    this.evictOldest();
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }

  takeAll(keys: readonly string[]): boolean {
    return keys.map((key) => this.take(key)).every(Boolean);
  }

  private evictOldest(): void {
    while (this.buckets.size > MAX_TRACKED_KEYS) {
      const oldest = this.buckets.keys().next();
      if (oldest.done === true) {
        return;
      }
      this.buckets.delete(oldest.value);
    }
  }
}
