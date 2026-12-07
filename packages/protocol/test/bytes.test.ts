import { describe, expect, it } from 'vitest';
import { toBytes } from '../src/bytes.js';

describe('toBytes', () => {
  it('passes a Uint8Array through unchanged', () => {
    const bytes = new Uint8Array([1, 2]);

    expect(toBytes(bytes)).toBe(bytes);
  });

  it('wraps an ArrayBuffer', () => {
    expect(toBytes(new Uint8Array([3, 4]).buffer)).toEqual(new Uint8Array([3, 4]));
  });

  it('joins fragments in order', () => {
    expect(toBytes([new Uint8Array([1]), new Uint8Array([2, 3])])).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });
});
