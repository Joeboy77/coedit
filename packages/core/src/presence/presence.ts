import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import type * as Y from 'yjs';
import { Emitter } from '../emitter.js';
import { timerScheduler, type Cancel, type Scheduler } from '../scheduler.js';
import { decodeAwarenessUpdate } from './awarenessUpdate.js';
import { presenceStateSchema, type PresenceState } from './presenceState.js';

export const PRESENCE_THROTTLE_MS = 80;

export interface PresenceTransport {
  send(payload: Uint8Array, to?: string): void;
}

export interface PresenceOptions {
  readonly scheduler?: Scheduler;
  readonly throttleMs?: number;
}

export interface Participant {
  readonly userId: string;
  readonly clientId: number;
  readonly state: PresenceState;
}

interface AwarenessChanges {
  readonly added: number[];
  readonly updated: number[];
  readonly removed: number[];
}

const LEFT_ORIGIN = 'left';

export class Presence {
  readonly onChange = new Emitter<undefined>();

  private readonly awareness: Awareness;
  private readonly owners = new Map<number, string>();
  private readonly scheduler: Scheduler;
  private readonly throttleMs: number;
  private cancelThrottle: Cancel | null = null;
  private pendingBroadcast = false;
  private rejectedCount = 0;
  private disposed = false;

  constructor(
    doc: Y.Doc,
    private readonly userId: string,
    initialState: PresenceState,
    private readonly transport: PresenceTransport,
    options: PresenceOptions = {},
  ) {
    this.scheduler = options.scheduler ?? timerScheduler;
    this.throttleMs = options.throttleMs ?? PRESENCE_THROTTLE_MS;
    this.awareness = new Awareness(doc);
    this.awareness.setLocalState(presenceStateSchema.parse(initialState));
    this.awareness.on('update', (changes: AwarenessChanges, origin: unknown) => {
      const ownChanged = [...changes.added, ...changes.updated].includes(this.awareness.clientID);
      if (origin === 'local' && ownChanged) {
        this.requestBroadcast();
      }
    });
    this.awareness.on('change', () => {
      this.onChange.emit(undefined);
    });
    this.broadcastNow();
  }

  get clientId(): number {
    return this.awareness.clientID;
  }

  get rejected(): number {
    return this.rejectedCount;
  }

  get localState(): PresenceState | null {
    const result = presenceStateSchema.safeParse(this.awareness.getLocalState());
    return result.success ? result.data : null;
  }

  update(change: Partial<Omit<PresenceState, 'user'>>): void {
    const current = this.localState;
    if (current === null || this.disposed) {
      return;
    }
    this.awareness.setLocalState(presenceStateSchema.parse({ ...current, ...change }));
  }

  participants(): Participant[] {
    const participants: Participant[] = [];
    for (const [clientId, raw] of this.awareness.getStates()) {
      const userId = this.owners.get(clientId);
      const state = presenceStateSchema.safeParse(raw);
      if (clientId !== this.awareness.clientID && userId !== undefined && state.success) {
        participants.push({ userId, clientId, state: state.data });
      }
    }
    return participants.sort((first, second) => first.userId.localeCompare(second.userId));
  }

  handleMessage(from: string, payload: Uint8Array): void {
    const entries = decodeAwarenessUpdate(payload);
    if (!entries?.every((entry) => this.acceptable(from, entry.clientId, entry.state))) {
      this.rejectedCount += 1;
      return;
    }
    const firstContact = entries.some((entry) => !this.owners.has(entry.clientId));
    for (const entry of entries) {
      this.owners.set(entry.clientId, from);
    }
    applyAwarenessUpdate(this.awareness, payload, from);
    if (firstContact) {
      this.transport.send(encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]), from);
    }
  }

  announce(): void {
    if (this.disposed) {
      return;
    }
    this.cancelThrottle?.();
    this.cancelThrottle = null;
    this.broadcastNow();
  }

  handlePeerLeft(userId: string): void {
    const clients = [...this.owners]
      .filter(([, owner]) => owner === userId)
      .map(([clientId]) => clientId);
    removeAwarenessStates(this.awareness, clients, LEFT_ORIGIN);
    for (const clientId of clients) {
      this.owners.delete(clientId);
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.cancelThrottle?.();
    this.cancelThrottle = null;
    this.awareness.setLocalState(null);
    this.transport.send(encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
    this.awareness.destroy();
    this.onChange.clear();
  }

  private acceptable(from: string, clientId: number, state: unknown): boolean {
    if (clientId === this.awareness.clientID) {
      return false;
    }
    const owner = this.owners.get(clientId);
    if (owner !== undefined && owner !== from) {
      return false;
    }
    if (state === null) {
      return owner === from;
    }
    const parsed = presenceStateSchema.safeParse(state);
    return parsed.success && parsed.data.user.id === from;
  }

  private requestBroadcast(): void {
    if (this.disposed) {
      return;
    }
    if (this.cancelThrottle !== null) {
      this.pendingBroadcast = true;
      return;
    }
    this.broadcastNow();
  }

  private broadcastNow(): void {
    this.pendingBroadcast = false;
    this.transport.send(encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
    this.cancelThrottle = this.scheduler.schedule(() => {
      this.cancelThrottle = null;
      if (this.pendingBroadcast) {
        this.broadcastNow();
      }
    }, this.throttleMs);
  }
}
