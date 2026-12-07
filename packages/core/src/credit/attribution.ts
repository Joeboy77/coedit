import * as Y from 'yjs';
import { z } from 'zod';
import { Emitter } from '../emitter.js';

export const MAX_KNOWN_CLIENTS = 100_000;

export interface Contributor {
  readonly userId: string;
  readonly name: string;
  readonly email: string | null;
  readonly githubLogin: string | null;
}

const contributorSchema = z.strictObject({
  userId: z.string().min(1),
  name: z.string().min(1).max(64),
  email: z.string().max(254).nullable(),
  githubLogin: z.string().max(39).nullable(),
});

const ledgerSchema = z.strictObject({
  version: z.literal(1),
  files: z.record(z.string(), z.array(z.string())),
  people: z.array(contributorSchema),
});

export type AuthoredMessageType = 'doc-update' | 'sync-step2';

export class UpdateAuthors {
  private readonly owners = new Map<string, string>();

  constructor(
    private readonly selfId: string,
    private readonly maxKnownClients = MAX_KNOWN_CLIENTS,
  ) {}

  authorsOf(docId: string, type: AuthoredMessageType, from: string, update: Uint8Array): string[] {
    let decoded: ReturnType<typeof Y.decodeUpdate>;
    try {
      decoded = Y.decodeUpdate(update);
    } catch {
      return [];
    }
    const inserted = decoded.structs.filter((struct) => struct instanceof Y.Item);
    if (type === 'doc-update') {
      if (inserted.length === 0 && decoded.ds.clients.size === 0) {
        return [];
      }
      for (const struct of inserted) {
        this.learn(docId, struct.id.client, from);
      }
      return from === this.selfId ? [] : [from];
    }
    const authors = new Set<string>();
    for (const struct of inserted) {
      const owner = this.owners.get(`${docId}:${String(struct.id.client)}`);
      if (owner !== undefined && owner !== this.selfId) {
        authors.add(owner);
      }
    }
    return [...authors];
  }

  private learn(docId: string, client: number, userId: string): void {
    if (this.owners.size >= this.maxKnownClients) {
      this.owners.clear();
    }
    this.owners.set(`${docId}:${String(client)}`, userId);
  }
}

export class AttributionLedger {
  readonly onChange = new Emitter<void>();
  private readonly files = new Map<string, Set<string>>();
  private readonly people = new Map<string, Contributor>();

  get isEmpty(): boolean {
    return this.files.size === 0;
  }

  static parse(text: string): AttributionLedger {
    const ledger = new AttributionLedger();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return ledger;
    }
    const result = ledgerSchema.safeParse(parsed);
    if (!result.success) {
      return ledger;
    }
    for (const person of result.data.people) {
      ledger.people.set(person.userId, person);
    }
    for (const [file, userIds] of Object.entries(result.data.files)) {
      const known = userIds.filter((userId) => ledger.people.has(userId));
      if (known.length > 0) {
        ledger.files.set(file, new Set(known));
      }
    }
    return ledger;
  }

  remember(contributor: Contributor): void {
    const known = this.people.get(contributor.userId);
    if (
      known?.name === contributor.name &&
      known.email === contributor.email &&
      known.githubLogin === contributor.githubLogin
    ) {
      return;
    }
    this.people.set(contributor.userId, contributor);
    this.onChange.emit();
  }

  record(file: string, userIds: readonly string[]): void {
    const known = userIds.filter((userId) => this.people.has(userId));
    if (known.length === 0) {
      return;
    }
    const authors = this.files.get(file) ?? new Set<string>();
    const before = authors.size;
    for (const userId of known) {
      authors.add(userId);
    }
    this.files.set(file, authors);
    if (authors.size !== before) {
      this.onChange.emit();
    }
  }

  contributorsOf(files: Iterable<string>): Contributor[] {
    const userIds = new Set<string>();
    for (const file of files) {
      for (const userId of this.files.get(file) ?? []) {
        userIds.add(userId);
      }
    }
    return [...userIds]
      .flatMap((userId) => {
        const person = this.people.get(userId);
        return person === undefined ? [] : [person];
      })
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  clear(files: Iterable<string>): void {
    let changed = false;
    for (const file of files) {
      changed = this.files.delete(file) || changed;
    }
    if (!changed) {
      return;
    }
    const used = new Set([...this.files.values()].flatMap((authors) => [...authors]));
    for (const userId of [...this.people.keys()]) {
      if (!used.has(userId)) {
        this.people.delete(userId);
      }
    }
    this.onChange.emit();
  }

  serialize(): string {
    const used = new Set([...this.files.values()].flatMap((authors) => [...authors]));
    return JSON.stringify({
      version: 1,
      files: Object.fromEntries([...this.files].map(([file, authors]) => [file, [...authors]])),
      people: [...this.people.values()].filter((person) => used.has(person.userId)),
    });
  }
}
