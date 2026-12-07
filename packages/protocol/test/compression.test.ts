import { describe, expect, it } from 'vitest';
import { COMPRESSION_THRESHOLD_BYTES, pack, unpack } from '../src/compression.js';

const compressible = new TextEncoder().encode('const value = 1;\n'.repeat(200));

function incompressible(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let state = 12_345;
  for (let index = 0; index < length; index += 1) {
    state = (state * 1_103_515_245 + 12_345) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
}

describe('compression', () => {
  it('keeps small payloads raw', () => {
    const data = new Uint8Array([1, 2, 3]);
    const packed = pack(data);

    expect(packed[0]).toBe(0);
    expect(unpack(packed, 100)).toEqual(data);
  });

  it('deflates payloads above the threshold', () => {
    const packed = pack(compressible);

    expect(compressible.length).toBeGreaterThan(COMPRESSION_THRESHOLD_BYTES);
    expect(packed[0]).toBe(1);
    expect(packed.length).toBeLessThan(compressible.length / 4);
    expect(unpack(packed, compressible.length)).toEqual(compressible);
  });

  it('keeps payloads raw when deflate would not shrink them', () => {
    const data = incompressible(2_000);

    expect(pack(data)[0]).toBe(0);
  });

  it('compresses small payloads when asked to', () => {
    const data = new TextEncoder().encode('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

    expect(pack(data, true)[0]).toBe(1);
    expect(unpack(pack(data, true), 1_000)).toEqual(data);
  });

  it('refuses to inflate past the size limit', () => {
    const bomb = pack(new Uint8Array(1_000_000));

    expect(bomb.length).toBeLessThan(5_000);
    expect(unpack(bomb, 10_000)).toBeNull();
  });

  it('refuses raw payloads past the size limit', () => {
    expect(unpack(pack(new Uint8Array(10)), 5)).toBeNull();
  });

  it('refuses an unknown format flag', () => {
    expect(unpack(new Uint8Array([7, 1, 2]), 100)).toBeNull();
  });

  it('refuses corrupt deflate data', () => {
    expect(unpack(new Uint8Array([1, 255, 255, 255, 255]), 100)).toBeNull();
  });

  it('refuses an empty payload', () => {
    expect(unpack(new Uint8Array(0), 100)).toBeNull();
  });
});
