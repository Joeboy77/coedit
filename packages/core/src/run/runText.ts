import type { RunState } from '../files/fileMessages.js';
import type { RunCommand } from './runRoom.js';

export function stateLine(state: RunState, exitCode: number | null, by: string | null): string {
  switch (state) {
    case 'running':
      return by === null ? 'Started' : `Started by ${by}`;
    case 'exited':
      return `Finished with exit code ${exitCode === null ? 'unknown' : String(exitCode)}`;
    case 'stopped':
      return 'Stopped';
    case 'failed':
      return 'Could not start';
    case 'denied':
      return 'The host did not allow this run';
    case 'unavailable':
      return 'This command is no longer available';
  }
}

export function commandDetail(command: RunCommand, by: string | null): string {
  if (command.state === 'running') {
    return by === null ? 'Running' : `Running, started by ${by}`;
  }
  return command.state === 'idle' ? '' : stateLine(command.state, null, null);
}
