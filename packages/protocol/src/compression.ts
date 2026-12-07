import { deflateSync, Inflate } from 'fflate';

export const COMPRESSION_THRESHOLD_BYTES = 512;

const RAW = 0;
const DEFLATED = 1;

class PayloadTooLarge extends Error {}

export function pack(data: Uint8Array, alwaysCompress = false): Uint8Array {
  if (alwaysCompress || data.length > COMPRESSION_THRESHOLD_BYTES) {
    const compressed = deflateSync(data);
    if (compressed.length < data.length) {
      return withFlag(DEFLATED, compressed);
    }
  }
  return withFlag(RAW, data);
}

function withFlag(flag: number, data: Uint8Array): Uint8Array {
  const packed = new Uint8Array(data.length + 1);
  packed[0] = flag;
  packed.set(data, 1);
  return packed;
}

export function unpack(packed: Uint8Array, maxBytes: number): Uint8Array | null {
  const flag = packed[0];
  const data = packed.subarray(1);
  if (flag === RAW) {
    return data.length <= maxBytes ? data : null;
  }
  if (flag !== DEFLATED) {
    return null;
  }
  return inflateWithin(data, maxBytes);
}

function inflateWithin(data: Uint8Array, maxBytes: number): Uint8Array | null {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const inflater = new Inflate((chunk) => {
    total += chunk.length;
    if (total > maxBytes) {
      throw new PayloadTooLarge();
    }
    chunks.push(chunk);
  });
  try {
    inflater.push(data, true);
  } catch {
    return null;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}
