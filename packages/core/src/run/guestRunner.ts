import { randomId } from '@coedit/protocol';
import type * as Y from 'yjs';
import { Emitter, type Unsubscribe } from '../emitter.js';
import { decodeFilePayload, encodeFilePayload } from '../files/fileMessages.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import { ROOM_MAPS } from '../roomDocument.js';
import { readRunCommands, readRunners, type RunCommand } from './runRoom.js';
import type { RunOutputEvent, RunService, RunStateEvent } from './runService.js';

export type GuestRunClient = Pick<
  RoomClient,
  | 'send'
  | 'onMessage'
  | 'participants'
  | 'isOpen'
  | 'onParticipantJoined'
  | 'onParticipantLeft'
  | 'onConnectionChange'
>;

export interface GuestRunnerOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: GuestRunClient;
  readonly userId: string;
  readonly hostUserId: string;
  readonly newRequestId?: () => string;
}

interface Received {
  readonly runId: string;
  readonly seq: number;
}

export class GuestRunner implements RunService {
  readonly onOutput = new Emitter<RunOutputEvent>();
  readonly onState = new Emitter<RunStateEvent>();
  readonly onChange = new Emitter<undefined>();
  private readonly requests = new Set<string>();
  private readonly received = new Map<string, Received>();
  private readonly unsubscribes: Unsubscribe[] = [];
  private disposed = false;

  constructor(private readonly options: GuestRunnerOptions) {
    const changed = (): void => {
      this.onChange.emit(undefined);
    };
    const { client, roomDoc } = options;
    this.unsubscribes.push(
      client.onMessage.on((message) => {
        this.receive(message);
      }),
      client.onParticipantJoined.on(changed),
      client.onParticipantLeft.on(changed),
      client.onConnectionChange.on(changed),
    );
    for (const name of [ROOM_MAPS.run, ROOM_MAPS.runners]) {
      const map = roomDoc.getMap<unknown>(name);
      map.observe(changed);
      this.unsubscribes.push(() => {
        map.unobserve(changed);
      });
    }
  }

  get selfId(): string {
    return this.options.userId;
  }

  commands(): Map<string, RunCommand> {
    return readRunCommands(this.options.roomDoc);
  }

  canRun(): boolean {
    return readRunners(this.options.roomDoc).has(this.options.userId);
  }

  isAvailable(): boolean {
    return (
      this.options.client.isOpen && this.options.client.participants.has(this.options.hostUserId)
    );
  }

  start(commandId: string): void {
    const requestId = (this.options.newRequestId ?? randomId)();
    this.requests.add(requestId);
    this.send('run-start', encodeFilePayload('run-start', { requestId, commandId }));
  }

  stop(commandId: string): void {
    this.send('run-stop', encodeFilePayload('run-stop', { commandId }));
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.onOutput.clear();
    this.onState.clear();
    this.onChange.clear();
  }

  private send(type: 'run-start' | 'run-stop', payload: Uint8Array): void {
    if (!this.disposed) {
      this.options.client.send(type, this.options.roomId, payload, this.options.hostUserId);
    }
  }

  private receive(message: ReceivedMessage): void {
    if (message.docId !== this.options.roomId || message.from !== this.options.hostUserId) {
      return;
    }
    if (message.type === 'run-output') {
      const payload = decodeFilePayload('run-output', message.payload);
      if (payload === null) {
        return;
      }
      const last = this.received.get(payload.commandId);
      if (last?.runId === payload.runId && payload.seq <= last.seq) {
        return;
      }
      this.received.set(payload.commandId, { runId: payload.runId, seq: payload.seq });
      this.onOutput.emit({
        commandId: payload.commandId,
        runId: payload.runId,
        stream: payload.stream,
        chunk: payload.chunk,
      });
    } else if (message.type === 'run-state') {
      const payload = decodeFilePayload('run-state', message.payload);
      if (payload === null) {
        return;
      }
      const requested = payload.requestId !== null && this.requests.delete(payload.requestId);
      this.onState.emit({
        commandId: payload.commandId,
        runId: payload.runId,
        state: payload.state,
        exitCode: payload.exitCode,
        startedBy: payload.startedBy,
        requested,
      });
    }
  }
}
