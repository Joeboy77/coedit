import { describe, expect, it } from 'vitest';
import { CancelledError, untilAborted } from '../../src/session/timeout.js';

describe('untilAborted', () => {
  it('pass the result through without a signal', async () => {
    await expect(untilAborted(Promise.resolve(3), undefined)).resolves.toBe(3);
  });

  it('reject at once when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(untilAborted(Promise.resolve(3), controller.signal)).rejects.toBeInstanceOf(
      CancelledError,
    );
  });

  it('reject when aborted while waiting', async () => {
    const controller = new AbortController();
    const waiting = untilAborted(new Promise<number>(() => undefined), controller.signal);
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(CancelledError);
  });

  it('resolve and reject with the promise when not aborted', async () => {
    const controller = new AbortController();
    await expect(untilAborted(Promise.resolve('done'), controller.signal)).resolves.toBe('done');
    await expect(
      untilAborted(Promise.reject(new Error('failed')), controller.signal),
    ).rejects.toThrow('failed');
  });
});
