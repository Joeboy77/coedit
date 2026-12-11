export const DEFAULT_REPORT_PATTERNS: readonly string[] = [
  '**/junit*.xml',
  '**/*junit*.xml',
  '**/TEST-*.xml',
  '**/test-results/**/*.xml',
  '**/test-reports/**/*.xml',
  '**/*test-report*.xml',
];

export function normalisePath(path: string): string {
  return path
    .replace(/^file:\/\//, '')
    .replace(/\\/g, '/')
    .replace(/^\/([A-Za-z]:\/)/, '$1')
    .replace(/^\.\//, '');
}

export function relativeTo(root: string, path: string, ignoreCase: boolean): string {
  const base = normalisePath(root).replace(/\/+$/, '');
  const target = normalisePath(path);
  const compare = (value: string): string => (ignoreCase ? value.toLowerCase() : value);
  return compare(target).startsWith(`${compare(base)}/`) ? target.slice(base.length + 1) : target;
}

export function rootPrefixPattern(root: string, ignoreCase: boolean): RegExp {
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefixes = [`${root}/`, `${root}\\`, `${normalisePath(root)}/`];
  return new RegExp(prefixes.map(escape).join('|'), ignoreCase ? 'gi' : 'g');
}

export function matchSharedPath(
  candidate: string,
  shared: readonly string[],
  ignoreCase: boolean,
): string | null {
  const compare = (value: string): string => (ignoreCase ? value.toLowerCase() : value);
  const wanted = compare(candidate);
  let best: string | null = null;
  for (const path of shared) {
    const current = compare(path);
    if (current === wanted || wanted.endsWith(`/${current}`)) {
      if (best === null || path.length > best.length) {
        best = path;
      }
    }
  }
  return best;
}
