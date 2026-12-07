import { afterEach, describe, expect, it, vi } from 'vitest';
import { Emitter } from '../src/emitter.js';
import { timerScheduler } from '../src/scheduler.js';

describe('Emitter', () => {
  it('delivers values to every listener until they unsubscribe', () => {
    const emitter = new Emitter<number>();
    const seen: number[] = [];
    const unsubscribe = emitter.on((value) => seen.push(value));
    emitter.on((value) => seen.push(value * 10));
    emitter.emit(1);
    unsubscribe();
    emitter.emit(2);

    expect(seen).toEqual([1, 10, 20]);
  });

  it('lets a listener unsubscribe while being called', () => {
    const emitter = new Emitter<string>();
    const seen: string[] = [];
    const unsubscribe = emitter.on((value) => {
      seen.push(value);
      unsubscribe();
    });
    emitter.on((value) => seen.push(`second:${value}`));
    emitter.emit('a');
    emitter.emit('b');

    expect(seen).toEqual(['a', 'second:a', 'second:b']);
  });

  it('drops every listener on clear', () => {
    const emitter = new Emitter<number>();
    const listener = vi.fn();
    emitter.on(listener);
    emitter.clear();
    emitter.emit(1);

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('timerScheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs a callback after the delay unless cancelled', () => {
    vi.useFakeTimers();
    const kept = vi.fn();
    const cancelled = vi.fn();
    timerScheduler.schedule(kept, 50);
    timerScheduler.schedule(cancelled, 50)();
    vi.advanceTimersByTime(49);
    expect(kept).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(kept).toHaveBeenCalledOnce();
    expect(cancelled).not.toHaveBeenCalled();
  });
});
