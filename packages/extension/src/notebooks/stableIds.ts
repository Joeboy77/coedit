export function stableIds(positions: readonly number[]): Set<number> {
  const tails: number[] = [];
  const tailIndex: number[] = [];
  const previous = new Array<number>(positions.length).fill(-1);
  positions.forEach((position, index) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((tails[middle] ?? 0) < position) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    tails[low] = position;
    tailIndex[low] = index;
    previous[index] = low > 0 ? (tailIndex[low - 1] ?? -1) : -1;
  });
  const kept = new Set<number>();
  for (let index = tailIndex[tails.length - 1] ?? -1; index !== -1; index = previous[index] ?? -1) {
    kept.add(index);
  }
  return kept;
}
