export interface ScopePaths {
  readonly onlyPaths?: ReadonlySet<string>;
  readonly excluded?: ReadonlySet<string>;
}

export function isWithin(path: string, parent: string): boolean {
  return path === parent || path.startsWith(`${parent}/`);
}

function isExcluded(scope: ScopePaths, path: string): boolean {
  return [...(scope.excluded ?? [])].some((excluded) => isWithin(path, excluded));
}

export function isInScope(scope: ScopePaths, path: string): boolean {
  if (isExcluded(scope, path)) {
    return false;
  }
  const { onlyPaths } = scope;
  return onlyPaths === undefined || [...onlyPaths].some((picked) => isWithin(path, picked));
}

export function leadsIntoScope(scope: ScopePaths, path: string, isDirectory: boolean): boolean {
  if (isInScope(scope, path)) {
    return true;
  }
  if (!isDirectory || isExcluded(scope, path) || scope.onlyPaths === undefined) {
    return false;
  }
  return [...scope.onlyPaths].some((picked) => isWithin(picked, path));
}

function withoutWithin(paths: ReadonlySet<string> | undefined, path: string): string[] {
  return [...(paths ?? [])].filter((candidate) => !isWithin(candidate, path));
}

function shape(onlyPaths: readonly string[] | undefined, excluded: readonly string[]): ScopePaths {
  return {
    ...(onlyPaths === undefined ? {} : { onlyPaths: new Set(onlyPaths) }),
    ...(excluded.length === 0 ? {} : { excluded: new Set(excluded) }),
  };
}

export function addToScope(scope: ScopePaths, path: string): ScopePaths {
  const excluded = [...(scope.excluded ?? [])].filter(
    (candidate) => !isWithin(candidate, path) && !isWithin(path, candidate),
  );
  if (scope.onlyPaths === undefined) {
    return shape(undefined, excluded);
  }
  const covered = [...scope.onlyPaths].some((picked) => isWithin(path, picked));
  const onlyPaths = covered
    ? [...scope.onlyPaths]
    : [...withoutWithin(scope.onlyPaths, path), path];
  return shape(onlyPaths, excluded);
}

export function removeFromScope(scope: ScopePaths, path: string): ScopePaths | null {
  if (path === '') {
    return null;
  }
  const excluded = withoutWithin(scope.excluded, path);
  if (scope.onlyPaths === undefined) {
    return shape(undefined, [...excluded, path]);
  }
  const onlyPaths = withoutWithin(scope.onlyPaths, path);
  if (onlyPaths.length === 0) {
    return null;
  }
  const insidePicked = onlyPaths.some((picked) => isWithin(path, picked));
  return shape(onlyPaths, insidePicked ? [...excluded, path] : excluded);
}

export function sameScope(first: ScopePaths, second: ScopePaths): boolean {
  const key = (scope: ScopePaths) =>
    JSON.stringify([
      scope.onlyPaths === undefined ? null : [...scope.onlyPaths].sort(),
      [...(scope.excluded ?? [])].sort(),
    ]);
  return key(first) === key(second);
}
