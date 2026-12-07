import { describe, expect, it } from 'vitest';
import { ManualScheduler } from '../src/manualScheduler.js';
import { pickIndex, seededRandom } from '../src/random.js';

describe('ManualScheduler', () => {
  it('runs tasks in due order as time advances', () => {
    const scheduler = new ManualScheduler();
    const order: string[] = [];
    scheduler.schedule(() => order.push('late'), 30);
    scheduler.schedule(() => order.push('early'), 10);
    scheduler.schedule(() => order.push('cancelled'), 5)();
    scheduler.advance(10);
    expect(order).toEqual(['early']);
    scheduler.advance(20);

    expect(order).toEqual(['early', 'late']);
    expect(scheduler.pending).toBe(0);
  });

  it('runs tasks scheduled by other tasks when running everything', () => {
    const scheduler = new ManualScheduler();
    const order: string[] = [];
    scheduler.schedule(() => {
      order.push('first');
      scheduler.schedule(() => order.push('second'), 40);
    }, 40);
    scheduler.runAll();

    expect(order).toEqual(['first', 'second']);
  });
});

describe('seededRandom', () => {
  it('repeats the same sequence for the same seed', () => {
    const first = seededRandom(7);
    const second = seededRandom(7);
    const values = Array.from({ length: 5 }, () => first());

    expect(values).toEqual(Array.from({ length: 5 }, () => second()));
    expect(values.every((value) => value >= 0 && value < 1)).toBe(true);
  });

  it('picks indexes inside the range', () => {
    expect(pickIndex(() => 0.999_999, 3)).toBe(2);
    expect(pickIndex(() => 0, 3)).toBe(0);
  });
});
