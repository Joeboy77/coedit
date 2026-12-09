import { basename } from 'node:path';
import { RunProcess } from '../run/runProcess.js';
import type { ShellHandlers, ShellProcess } from './terminalService.js';

export function shellCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'win32') {
    return `"${env['ComSpec'] ?? 'cmd.exe'}" /Q /D`;
  }
  return env['SHELL'] ?? '/bin/sh';
}

export function shellName(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const command =
    platform === 'win32' ? (env['ComSpec'] ?? 'cmd.exe') : (env['SHELL'] ?? '/bin/sh');
  return basename(command.replace(/\\/g, '/')) || 'shell';
}

export function startShell(cwd: string, handlers: ShellHandlers): ShellProcess {
  const shell = new RunProcess({
    command: shellCommand(),
    cwd,
    env: { ...process.env, TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat' },
    masker: handlers.masker,
    input: true,
    onOutput: (_stream, chunk) => {
      handlers.onOutput(chunk);
    },
    onExit: (exit) => {
      handlers.onExit(exit.code);
    },
  });
  return {
    write: (text) => shell.write(text),
    stop: () => {
      shell.stop();
    },
  };
}
