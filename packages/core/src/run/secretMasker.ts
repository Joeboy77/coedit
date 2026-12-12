import { MIN_SECRET_LENGTH } from '../redact.js';

export const MASK = '••••';
export const MAX_SECRET_LENGTH = 4_096;
export const MAX_SECRETS_PER_FILE = 500;
export const MAX_SECRETS = 5_000;
export const MAX_PATTERNS = 50;
export const MAX_HELD_LENGTH = 4 * MAX_SECRET_LENGTH;

export interface Secret {
  readonly name: string;
  readonly value: string;
}

const BORING = new Set(['true', 'false', 'null', 'none', 'yes', 'no', 'on', 'off', 'undefined']);
const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*(.*?)\s*$/;
const TOKEN = /[A-Za-z0-9+/_\-.~]{16,}={0,2}/g;
const LETTER = /[A-Za-z]/;
const DIGIT = /[0-9]/;
const PEM_MARKER = /^-----(BEGIN|END) [A-Z0-9 ]+-----$/;
export const HIDE_ALL = (): string => MASK;
const NAME_CHARACTERS = /[^A-Za-z0-9_.-]/g;

function isSecretLike(value: string): boolean {
  return (
    value.length >= MIN_SECRET_LENGTH &&
    value.length <= MAX_SECRET_LENGTH &&
    !BORING.has(value.toLowerCase())
  );
}

function cleanName(name: string): string {
  return name.replace(NAME_CHARACTERS, '').slice(0, 64);
}

function unquote(raw: string): string {
  const value = raw.trim();
  const quote = value[0];
  if ((quote === '"' || quote === "'" || quote === '`') && value.length >= 2) {
    const end = value.lastIndexOf(quote);
    return end > 0 ? value.slice(1, end) : value.slice(1);
  }
  const comment = value.search(/\s#/);
  return (comment >= 0 ? value.slice(0, comment) : value).trim().replace(/[,;]$/, '');
}

function jsonSecrets(value: unknown, name: string, into: Secret[]): void {
  if (typeof value === 'string') {
    into.push({ name, value });
  } else if (Array.isArray(value)) {
    for (const item of value) {
      jsonSecrets(item, name, into);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      jsonSecrets(item, key, into);
    }
  }
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function readSecrets(path: string, content: string): Secret[] {
  const file = fileName(path);
  const candidates: Secret[] = [];
  if (path.toLowerCase().endsWith('.json')) {
    try {
      jsonSecrets(JSON.parse(content), file, candidates);
    } catch {
      candidates.length = 0;
    }
  }
  let inPem = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    const marker = PEM_MARKER.exec(line);
    if (marker !== null) {
      inPem = marker[1] === 'BEGIN';
      continue;
    }
    if (inPem) {
      candidates.push({ name: file, value: line });
      continue;
    }
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const assignment = ASSIGNMENT.exec(line);
    const assigned = assignment?.[2] === undefined ? '' : unquote(assignment[2]);
    const name = assigned.length > 0 ? (assignment?.[1] ?? file) : file;
    const value = assigned.length > 0 ? assigned : line;
    if (assigned.length > 0) {
      candidates.push({ name, value });
    }
    for (const token of value.match(TOKEN) ?? []) {
      if (LETTER.test(token) && DIGIT.test(token)) {
        candidates.push({ name, value: token });
      }
    }
  }
  const unique = new Map<string, Secret>();
  for (const candidate of candidates) {
    const value = candidate.value.trim();
    if (isSecretLike(value) && !unique.has(value)) {
      unique.set(value, { name: cleanName(candidate.name), value });
    }
  }
  return [...unique.values()].slice(0, MAX_SECRETS_PER_FILE);
}

export function maskFor(name: string | null): string {
  return name === null || name.length === 0 ? MASK : `${MASK}[${name}]`;
}

interface Match {
  readonly start: number;
  readonly end: number;
  readonly name: string | null;
}

function variants(secret: Secret): Secret[] {
  const { name, value } = secret;
  const lines = /[\r\n]/.test(value)
    ? value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => isSecretLike(line) && !PEM_MARKER.test(line))
    : [];
  const forms = [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), ...lines];
  return [...new Set(forms)].map((form) => ({ name, value: form }));
}

function globalPattern(pattern: RegExp): RegExp {
  return new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  );
}

export class SecretMasker {
  private readonly secrets: readonly Secret[];
  private readonly sorted: readonly string[];
  private readonly patterns: readonly RegExp[];

  constructor(secrets: Iterable<Secret>, patterns: readonly RegExp[] = []) {
    const all = new Map<string, Secret>();
    for (const secret of secrets) {
      if (!isSecretLike(secret.value)) {
        continue;
      }
      for (const variant of variants(secret)) {
        if (!all.has(variant.value)) {
          all.set(variant.value, { name: cleanName(variant.name), value: variant.value });
        }
      }
      if (all.size >= MAX_SECRETS) {
        break;
      }
    }
    this.secrets = [...all.values()].sort((left, right) => right.value.length - left.value.length);
    this.sorted = [...all.keys()].sort();
    this.patterns = patterns.slice(0, MAX_PATTERNS).map(globalPattern);
  }

  get longest(): number {
    return this.secrets[0]?.value.length ?? 0;
  }

  get size(): number {
    return this.secrets.length;
  }

  get hasPatterns(): boolean {
    return this.patterns.length > 0;
  }

  couldContinue(fragment: string): boolean {
    let low = 0;
    let high = this.sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((this.sorted[middle] ?? '') < fragment) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return [this.sorted[low], this.sorted[low + 1]].some(
      (candidate) =>
        candidate !== undefined &&
        candidate.length > fragment.length &&
        candidate.startsWith(fragment),
    );
  }

  mask(text: string): string {
    return this.render(text, this.find(text), text.length);
  }

  find(text: string): Match[] {
    const found: Match[] = [];
    for (const secret of this.secrets) {
      let from = text.indexOf(secret.value);
      while (from >= 0) {
        found.push({ start: from, end: from + secret.value.length, name: secret.name });
        from = text.indexOf(secret.value, from + 1);
      }
    }
    for (const pattern of this.patterns) {
      for (const match of text.matchAll(pattern)) {
        if (match[0].length > 0) {
          found.push({ start: match.index, end: match.index + match[0].length, name: null });
        }
      }
    }
    found.sort((left, right) => left.start - right.start || right.end - left.end);
    const chosen: Match[] = [];
    for (const match of found) {
      const last = chosen.at(-1);
      if (last === undefined || match.start >= last.end) {
        chosen.push(match);
      } else if (match.end > last.end) {
        chosen[chosen.length - 1] = { ...last, end: match.end };
      }
    }
    return chosen;
  }

  render(text: string, matches: readonly Match[], upTo: number): string {
    let output = '';
    let cursor = 0;
    for (const match of matches) {
      if (match.start >= upTo) {
        break;
      }
      output += text.slice(cursor, match.start) + maskFor(match.name);
      cursor = match.end;
    }
    return output + text.slice(cursor, Math.max(cursor, upTo));
  }
}

export class StreamRedactor {
  private held = '';

  constructor(private readonly masker: SecretMasker) {}

  get pending(): boolean {
    return this.held.length > 0;
  }

  push(chunk: string): string {
    const text = this.held + chunk;
    const matches = this.masker.find(text);
    const cut = this.cutFor(text, matches);
    this.held = text.slice(cut);
    return this.masker.render(text, matches, cut);
  }

  flush(): string {
    const rest = this.masker.mask(this.held);
    this.held = '';
    return rest;
  }

  idle(): string {
    const text = this.held;
    const matches = this.masker.find(text);
    let cut = text.length;
    for (
      let start = Math.max(0, text.length - this.masker.longest);
      start < text.length;
      start += 1
    ) {
      if (this.masker.couldContinue(text.slice(start))) {
        cut = start;
        break;
      }
    }
    for (const match of matches) {
      if (match.start < cut && match.end > cut) {
        cut = match.start;
      }
    }
    this.held = text.slice(cut);
    return this.masker.render(text, matches, cut);
  }

  private cutFor(text: string, matches: readonly Match[]): number {
    let safe = Math.max(0, text.length - Math.max(0, this.masker.longest - 1));
    if (this.masker.hasPatterns) {
      const lineEnd = text.lastIndexOf('\n') + 1;
      if (text.length - lineEnd <= MAX_HELD_LENGTH) {
        safe = Math.min(safe, lineEnd);
      }
    }
    for (const match of matches) {
      if (match.start < safe && match.end > safe) {
        return text.length - match.start > MAX_HELD_LENGTH ? match.end : match.start;
      }
    }
    return safe;
  }
}
