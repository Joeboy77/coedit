export const MASK = '••••••';
export const MIN_MASKED_LENGTH = 4;
export const MAX_SECRET_LENGTH = 4_096;
export const MAX_SECRETS_PER_FILE = 500;
export const MAX_SECRETS = 5_000;
export const MAX_HELD_LENGTH = 4 * MAX_SECRET_LENGTH;

const BORING = new Set(['true', 'false', 'null', 'none', 'yes', 'no', 'on', 'off', 'undefined']);
const ASSIGNMENT = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*[=:]\s*(.*?)\s*$/;
const TOKEN = /[A-Za-z0-9+/=_\-.~]{16,}/g;
const PEM_MARKER = /^-----(BEGIN|END) [A-Z0-9 ]+-----$/;

function isSecretLike(value: string): boolean {
  if (value.length < MIN_MASKED_LENGTH || value.length > MAX_SECRET_LENGTH) {
    return false;
  }
  if (BORING.has(value.toLowerCase())) {
    return false;
  }
  return !(/^\d+$/.test(value) && value.length < 6);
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

function jsonStrings(value: unknown, into: string[]): void {
  if (typeof value === 'string') {
    into.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      jsonStrings(item, into);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) {
      jsonStrings(item, into);
    }
  }
}

export function secretValues(path: string, content: string): string[] {
  const candidates: string[] = [];
  if (path.toLowerCase().endsWith('.json')) {
    try {
      jsonStrings(JSON.parse(content), candidates);
    } catch {
      candidates.length = 0;
    }
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#') || PEM_MARKER.test(line)) {
      continue;
    }
    const assignment = ASSIGNMENT.exec(line);
    const value = assignment?.[1] === undefined ? line : unquote(assignment[1]);
    if (assignment !== null) {
      candidates.push(value);
    }
    for (const token of value.match(TOKEN) ?? []) {
      candidates.push(token);
    }
  }
  const unique = [...new Set(candidates.map((value) => value.trim()))].filter(isSecretLike);
  return unique.slice(0, MAX_SECRETS_PER_FILE);
}

function variants(secret: string): string[] {
  const encoded = encodeURIComponent(secret);
  return encoded === secret ? [secret] : [secret, encoded];
}

interface Match {
  readonly start: number;
  readonly end: number;
}

export class SecretMasker {
  private readonly secrets: readonly string[];

  constructor(secrets: Iterable<string>) {
    const all = new Set<string>();
    for (const secret of secrets) {
      if (!isSecretLike(secret)) {
        continue;
      }
      for (const variant of variants(secret)) {
        all.add(variant);
      }
      if (all.size >= MAX_SECRETS) {
        break;
      }
    }
    this.secrets = [...all].sort((left, right) => right.length - left.length);
  }

  get longest(): number {
    return this.secrets[0]?.length ?? 0;
  }

  get size(): number {
    return this.secrets.length;
  }

  mask(text: string): string {
    return this.render(text, this.find(text), text.length);
  }

  find(text: string): Match[] {
    const found: Match[] = [];
    for (const secret of this.secrets) {
      let from = text.indexOf(secret);
      while (from >= 0) {
        found.push({ start: from, end: from + secret.length });
        from = text.indexOf(secret, from + 1);
      }
    }
    found.sort((left, right) => left.start - right.start || right.end - left.end);
    const chosen: Match[] = [];
    let covered = 0;
    for (const match of found) {
      if (match.start >= covered) {
        chosen.push(match);
        covered = match.end;
      } else if (match.end > covered) {
        const last = chosen[chosen.length - 1];
        if (last !== undefined) {
          chosen[chosen.length - 1] = { start: last.start, end: match.end };
          covered = match.end;
        }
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
      output += text.slice(cursor, match.start) + MASK;
      cursor = match.end;
    }
    return output + text.slice(cursor, Math.max(cursor, upTo));
  }
}

export class StreamRedactor {
  private held = '';

  constructor(private readonly masker: SecretMasker) {}

  push(chunk: string): string {
    const text = this.held + chunk;
    const longest = this.masker.longest;
    if (longest === 0) {
      this.held = '';
      return text;
    }
    const matches = this.masker.find(text);
    const safe = Math.max(0, text.length - (longest - 1));
    let cut = safe;
    for (const match of matches) {
      if (match.start < safe && match.end > safe) {
        cut = text.length - match.start > MAX_HELD_LENGTH ? match.end : match.start;
      }
    }
    this.held = text.slice(cut);
    return this.masker.render(text, matches, cut);
  }

  flush(): string {
    const rest = this.masker.mask(this.held);
    this.held = '';
    return rest;
  }
}
