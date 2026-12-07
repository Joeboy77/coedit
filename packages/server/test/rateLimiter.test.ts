import { describe, expect, it } from 'vitest';
import { MAX_TRACKED_KEYS, RateLimiter } from '../src/rateLimiter.js';

describe('RateLimiter', () => {
  it('allows a burst up to capacity and then refills over time', () => {
    let now = 0;
    const limiter = new RateLimiter({ capacity: 2, refillPerMinute: 2 }, () => now);

    expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([true, true, false]);
    expect(limiter.take('b')).toBe(true);
    now += 30_000;
    expect(limiter.take('a')).toBe(true);
    expect(limiter.take('a')).toBe(false);
  });

  it('charges every key and fails if any is exhausted', () => {
    const limiter = new RateLimiter({ capacity: 1, refillPerMinute: 1 }, () => 0);

    expect(limiter.takeAll(['user', 'ip'])).toBe(true);
    expect(limiter.takeAll(['other', 'ip'])).toBe(false);
  });

  it('bounds the keys it remembers', () => {
    const limiter = new RateLimiter({ capacity: 1, refillPerMinute: 1 }, () => 0);
    limiter.take('first');
    for (let index = 0; index < MAX_TRACKED_KEYS; index += 1) {
      limiter.take(`key-${String(index)}`);
    }

    expect(limiter.take('first')).toBe(true);
  });
});
