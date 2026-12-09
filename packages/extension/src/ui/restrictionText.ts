import {
  emailDomainSchema,
  githubLoginSchema,
  MAX_RESTRICTION_ENTRIES,
  type RoomRestriction,
} from '@coedit/protocol';

export type ParsedRestriction =
  | { readonly ok: true; readonly restriction: RoomRestriction }
  | { readonly ok: false; readonly error: string };

function entryOf(raw: string): string {
  const trimmed = raw.replace(/^@+/, '');
  const at = trimmed.lastIndexOf('@');
  return at === -1 ? trimmed : trimmed.slice(at + 1);
}

export function parseRestriction(text: string): ParsedRestriction {
  const logins = new Set<string>();
  const domains = new Set<string>();
  for (const raw of text.split(/[\s,;]+/).filter((part) => part.length > 0)) {
    const entry = entryOf(raw);
    const isDomain = entry.includes('.');
    const parsed = (isDomain ? emailDomainSchema : githubLoginSchema).safeParse(entry);
    if (!parsed.success) {
      return {
        ok: false,
        error: `"${raw}" is not a GitHub account or an email domain.`,
      };
    }
    (isDomain ? domains : logins).add(parsed.data);
  }
  if (logins.size + domains.size === 0) {
    return { ok: false, error: 'Add at least one GitHub account or email domain.' };
  }
  if (logins.size > MAX_RESTRICTION_ENTRIES || domains.size > MAX_RESTRICTION_ENTRIES) {
    return {
      ok: false,
      error: `Use at most ${String(MAX_RESTRICTION_ENTRIES)} accounts and ${String(MAX_RESTRICTION_ENTRIES)} domains.`,
    };
  }
  return {
    ok: true,
    restriction: { githubLogins: [...logins].sort(), emailDomains: [...domains].sort() },
  };
}

function entriesOf(restriction: RoomRestriction): string[] {
  return [...restriction.githubLogins, ...restriction.emailDomains.map((domain) => `@${domain}`)];
}

export function restrictionEntries(restriction: RoomRestriction | null): string {
  return restriction === null ? '' : entriesOf(restriction).join(', ');
}

export function restrictionSummary(restriction: RoomRestriction | null): string {
  if (restriction === null) {
    return 'Anyone with the link can ask to join';
  }
  const entries = entriesOf(restriction);
  const shown = entries.slice(0, 3).join(', ');
  const more = entries.length > 3 ? ` and ${String(entries.length - 3)} more` : '';
  return `Only ${shown}${more} can ask to join`;
}
