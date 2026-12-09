import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { VerifiedClaims } from './policy.js';

export const AUDIT_EVENTS = [
  'sign_in',
  'sign_in_denied',
  'room_created',
  'room_create_denied',
  'room_deleted',
  'room_expired',
  'room_restricted',
  'join_requested',
  'join_refused',
  'join_approved',
  'join_declined',
  'participant_removed',
] as const;

export type AuditEventName = (typeof AUDIT_EVENTS)[number];

export const auditEntrySchema = z.strictObject({
  at: z.string(),
  event: z.enum(AUDIT_EVENTS),
  roomId: z.string().optional(),
  userId: z.string().optional(),
  github: z.string().optional(),
  sso: z.string().optional(),
  reason: z.string().optional(),
});

export type AuditEntry = z.infer<typeof auditEntrySchema>;

export interface AuditEvent {
  readonly event: AuditEventName;
  readonly roomId?: string;
  readonly userId?: string;
  readonly claims?: VerifiedClaims;
  readonly reason?: string;
}

export interface AuditSink {
  record(event: AuditEvent): void;
}

export const NO_AUDIT: AuditSink = { record: () => undefined };

const DAY_MS = 24 * 60 * 60_000;

export class AuditLog implements AuditSink {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly retentionDays: number,
    private readonly onError: () => void = () => undefined,
    private readonly now: () => number = Date.now,
  ) {}

  record(event: AuditEvent): void {
    const github = event.claims?.github ?? null;
    const sso = event.claims?.sso ?? null;
    const entry: AuditEntry = {
      at: new Date(this.now()).toISOString(),
      event: event.event,
      ...(event.roomId === undefined ? {} : { roomId: event.roomId }),
      ...(event.userId === undefined ? {} : { userId: event.userId }),
      ...(github === null ? {} : { github }),
      ...(sso === null ? {} : { sso: `${sso.issuer}#${sso.subject}` }),
      ...(event.reason === undefined ? {} : { reason: event.reason }),
    };
    void this.enqueue(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    });
  }

  async entries(since: number | null = null, until: number | null = null): Promise<AuditEntry[]> {
    await this.queue;
    return (await this.read()).filter((entry) => {
      const at = Date.parse(entry.at);
      return (since === null || at >= since) && (until === null || at < until);
    });
  }

  prune(): Promise<void> {
    return this.enqueue(async () => {
      const cutoff = this.now() - this.retentionDays * DAY_MS;
      const all = await this.read();
      const kept = all.filter((entry) => Date.parse(entry.at) >= cutoff);
      if (kept.length === all.length) {
        return;
      }
      const temporary = `${this.path}.tmp`;
      await writeFile(temporary, kept.map((entry) => `${JSON.stringify(entry)}\n`).join(''), {
        mode: 0o600,
      });
      await rename(temporary, this.path);
    });
  }

  flush(): Promise<void> {
    return this.queue;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task).catch(() => {
      this.onError();
    });
    this.queue = next;
    return next;
  }

  private async read(): Promise<AuditEntry[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch {
      return [];
    }
    const entries: AuditEntry[] = [];
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) {
        continue;
      }
      try {
        const parsed = auditEntrySchema.safeParse(JSON.parse(line));
        if (parsed.success) {
          entries.push(parsed.data);
        }
      } catch {
        continue;
      }
    }
    return entries;
  }
}
