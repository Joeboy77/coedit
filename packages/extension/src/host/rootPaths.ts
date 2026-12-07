export function trimTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, '');
}

function comparable(path: string, ignoreCase: boolean): string {
  const trimmed = trimTrailingSlashes(path);
  return ignoreCase ? trimmed.toLowerCase() : trimmed;
}

export function isSamePath(first: string, second: string, ignoreCase: boolean): boolean {
  return comparable(first, ignoreCase) === comparable(second, ignoreCase);
}

export function pathBelow(root: string, path: string, ignoreCase: boolean): string | null {
  const rootPath = trimTrailingSlashes(root);
  const prefix = `${comparable(rootPath, ignoreCase)}/`;
  const candidate = ignoreCase ? path.toLowerCase() : path;
  return candidate.startsWith(prefix) ? path.slice(rootPath.length + 1) : null;
}
