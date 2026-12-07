export const MAX_PATH_LENGTH = 4_096;
export const MAX_SEGMENT_LENGTH = 255;

const FORBIDDEN_SYMBOLS: ReadonlySet<string> = new Set(['\\', ':', '*', '?', '"', '<', '>', '|']);
const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;

function hasForbiddenCharacter(segment: string): boolean {
  for (const character of segment) {
    const code = character.charCodeAt(0);
    if (code < FIRST_PRINTABLE || code === DELETE || FORBIDDEN_SYMBOLS.has(character)) {
      return true;
    }
  }
  return false;
}

export function normaliseSharedPath(input: string): string | null {
  if (input.length === 0 || input.length > MAX_PATH_LENGTH || input.startsWith('/')) {
    return null;
  }
  const segments = input.split('/');
  const valid = segments.every(
    (segment) =>
      segment.length > 0 &&
      segment.length <= MAX_SEGMENT_LENGTH &&
      segment !== '.' &&
      segment !== '..' &&
      segment.trim() === segment &&
      !segment.endsWith('.') &&
      !hasForbiddenCharacter(segment),
  );
  return valid ? segments.join('/') : null;
}

export function parentOf(path: string): string | null {
  const index = path.lastIndexOf('/');
  return index === -1 ? null : path.slice(0, index);
}

export function isWithin(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`);
}
