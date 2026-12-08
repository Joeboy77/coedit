export interface FileBadge {
  readonly badge: string;
  readonly tooltip: string;
}

function initialOf(name: string): string {
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(name.trim());
  const first = segments[Symbol.iterator]().next();
  return first.done === true ? '?' : first.value.segment.toUpperCase();
}

export function badgeFor(names: readonly string[]): FileBadge | null {
  if (names.length === 0) {
    return null;
  }
  const sorted = [...names].sort((left, right) => left.localeCompare(right));
  const badge =
    sorted.length === 1 ? initialOf(sorted[0] ?? '') : String(Math.min(sorted.length, 99));
  const listed =
    sorted.length <= 2
      ? sorted.join(' and ')
      : `${sorted.slice(0, -1).join(', ')} and ${sorted.at(-1) ?? ''}`;
  return { badge, tooltip: `Open by ${listed}` };
}
