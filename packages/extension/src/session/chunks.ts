export function splitChunks(bytes: Uint8Array, size: number): Uint8Array[] {
  const total = Math.max(1, Math.ceil(bytes.length / size));
  return Array.from({ length: total }, (_, index) =>
    bytes.subarray(index * size, (index + 1) * size),
  );
}

export function joinChunks(
  chunks: ReadonlyMap<number, Uint8Array>,
  total: number,
): Uint8Array | null {
  const parts = Array.from({ length: total }, (_, index) => chunks.get(index));
  const present = parts.filter((part): part is Uint8Array => part !== undefined);
  if (present.length !== total) {
    return null;
  }
  const bytes = new Uint8Array(present.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of present) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
