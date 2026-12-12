import type { Emitter } from '../emitter.js';
import type { RunState } from '../files/fileMessages.js';
import type { RunCommand } from './runRoom.js';

export type RunStream = 'stdout' | 'stderr';

export interface RunOutputEvent {
  readonly commandId: string;
  readonly runId: string;
  readonly stream: RunStream;
  readonly chunk: string;
}

export interface RunStateEvent {
  readonly commandId: string;
  readonly runId: string | null;
  readonly state: RunState;
  readonly exitCode: number | null;
  readonly startedBy: string | null;
  readonly requested: boolean;
}

export interface RunService {
  readonly onOutput: Emitter<RunOutputEvent>;
  readonly onState: Emitter<RunStateEvent>;
  readonly onChange: Emitter<undefined>;
  readonly selfId: string;
  commands(): Map<string, RunCommand>;
  canRun(): boolean;
  isAvailable(): boolean;
  start(commandId: string): void;
  stop(commandId: string): void;
  dispose(): void;
}
