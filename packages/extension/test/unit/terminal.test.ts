import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  readTerminal,
  ROOM_MAPS,
  SecretMasker,
  TERMINAL_BACKLOG_CHARS,
  type ReceivedMessage,
} from '@coedit/core';
import type { Role } from '@coedit/protocol';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { RunProcess } from '../../src/run/runProcess.js';
import { shellCommand, shellName } from '../../src/terminal/shell.js';
import {
  echoLine,
  exitNotice,
  GuestTerminal,
  HostTerminal,
  type ShellHandlers,
  type TerminalClient,
} from '../../src/terminal/terminalService.js';
import {
  shellAccessWarning,
  terminalBanner,
  toTerminalText,
} from '../../src/terminal/terminalText.js';
import { contextValueOf, describePerson, type Person } from '../../src/presence/person.js';

const SECRET = 'sk_live_terminal_42';
const masker = new SecretMasker([{ name: 'API_KEY', value: SECRET }]);

interface Sent {
  readonly type: string;
  readonly payload: Uint8Array;
  readonly to: string | undefined;
}

function fakeClient(roles: Record<string, Role>) {
  const onMessage = new Emitter<ReceivedMessage>();
  const onParticipantJoined = new Emitter<string>();
  const sent: Sent[] = [];
  const client: TerminalClient = {
    onMessage,
    onParticipantJoined,
    send: (type, _docId, payload, to) => {
      sent.push({ type, payload, to });
    },
    roleOf: (userId) => roles[userId] ?? null,
    profileOf: (userId) => (userId in roles ? { name: `Name ${userId}`, github: null } : null),
  };
  return { client, onMessage, onParticipantJoined, sent };
}

function message(from: string, type: ReceivedMessage['type'], payload: Uint8Array) {
  return { type, docId: 'room', from, payload, directed: false } as ReceivedMessage;
}

function hostTerminal() {
  const roomDoc = new Y.Doc();
  const fake = fakeClient({ host: 'host', ama: 'editor', yaw: 'viewer' });
  const written: string[] = [];
  let handlers: ShellHandlers | null = null;
  let stopped = 0;
  let next = 0;
  const terminal = new HostTerminal({
    roomId: 'room',
    roomDoc,
    client: fake.client,
    userId: 'host',
    hostUserId: 'host',
    displayName: 'Host',
    shellName: 'bash',
    readMasker: () => Promise.resolve(masker),
    startShell: (given) => {
      handlers = given;
      return {
        write: (text) => {
          written.push(text);
          return true;
        },
        stop: () => {
          stopped += 1;
        },
      };
    },
    newId: () => {
      next += 1;
      return `term${String(next)}`;
    },
    now: () => 7,
  });
  const shell = (): ShellHandlers => {
    if (handlers === null) {
      throw new Error('The shell has not started.');
    }
    return handlers;
  };
  const input = (from: string, line: string, terminalId = 'term1'): void => {
    fake.onMessage.emit(
      message(from, 'terminal-input', encodeFilePayload('terminal-input', { terminalId, line })),
    );
  };
  const outputs = () =>
    fake.sent
      .filter((sent) => sent.type === 'terminal-output')
      .map((sent) => ({ to: sent.to, ...decodeFilePayload('terminal-output', sent.payload) }));
  return {
    roomDoc,
    fake,
    terminal,
    written,
    shell,
    input,
    outputs,
    stopped: () => stopped,
  };
}

describe('HostTerminal', () => {
  it('opens one shell and lets the host type, echoing each line masked', async () => {
    const host = hostTerminal();
    expect(host.terminal.isOpen).toBe(false);
    expect(host.terminal.canType()).toBe(false);
    await Promise.all([host.terminal.open(), host.terminal.open()]);
    expect(host.terminal.isOpen).toBe(true);
    expect(readTerminal(host.roomDoc)).toEqual({
      terminalId: 'term1',
      shell: 'bash',
      writers: [],
      paused: false,
      openedAt: 7,
    });
    expect(host.terminal.canType()).toBe(true);
    host.terminal.send(`export API_KEY=${SECRET}`);
    expect(host.written).toEqual([`export API_KEY=${SECRET}\n`]);
    expect(host.terminal.backlog()).toBe('Host$ export API_KEY=••••[API_KEY]\n');
    host.shell().onOutput('done\n');
    expect(host.outputs().map((output) => [output.seq, output.chunk, output.to])).toEqual([
      [1, 'Host$ export API_KEY=••••[API_KEY]\n', undefined],
      [2, 'done\n', undefined],
    ]);
    host.terminal.send('two\nlines');
    expect(host.written).toHaveLength(1);
  });

  it('accepts a guest’s lines only while they are allowed and the host has not taken control', async () => {
    const host = hostTerminal();
    host.input('ama', 'ls');
    await host.terminal.open();
    host.input('ama', 'ls');
    expect(host.written).toEqual([]);
    host.terminal.grant('ama');
    host.terminal.grant('ama');
    expect(readTerminal(host.roomDoc)?.writers).toEqual(['ama']);
    host.input('ama', 'ls', 'old-terminal');
    host.input('ama', 'ls');
    expect(host.written).toEqual(['ls\n']);
    expect(host.terminal.backlog()).toContain('Name ama$ ls\n');
    host.terminal.setPaused(true);
    host.terminal.setPaused(true);
    host.input('ama', 'pwd');
    host.terminal.send('whoami');
    expect(host.written).toEqual(['ls\n', 'whoami\n']);
    host.terminal.setPaused(false);
    host.input('ama', 'pwd');
    host.terminal.revoke('ama');
    host.terminal.revoke('ama');
    host.input('ama', 'date');
    expect(host.written).toEqual(['ls\n', 'whoami\n', 'pwd\n']);

    host.terminal.grant('yaw');
    host.input('yaw', 'rm -rf /');
    host.input('stranger', 'rm -rf /');
    host.fake.onMessage.emit(message('ama', 'terminal-input', new Uint8Array([1])));
    expect(host.written).toEqual(['ls\n', 'whoami\n', 'pwd\n']);
  });

  it('sends the recent output to someone who joins and keeps it bounded', async () => {
    const host = hostTerminal();
    host.fake.onParticipantJoined.emit('ama');
    expect(host.outputs()).toEqual([]);
    await host.terminal.open();
    host.shell().onOutput('first\n');
    host.fake.onParticipantJoined.emit('ama');
    expect(host.outputs().filter((output) => output.to === 'ama')).toEqual([
      { to: 'ama', terminalId: 'term1', seq: 1, chunk: 'first\n' },
    ]);
    const big = 'x'.repeat(30_000);
    for (let index = 0; index < 12; index += 1) {
      host.shell().onOutput(big);
    }
    expect(host.terminal.backlog().length).toBeLessThanOrEqual(TERMINAL_BACKLOG_CHARS);
    expect(host.terminal.backlog().startsWith('first')).toBe(false);
  });

  it('closes when the shell exits or the host closes it, and undoes foreign writes', async () => {
    const host = hostTerminal();
    await host.terminal.open();
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(host.roomDoc));
    remote.getMap(ROOM_MAPS.terminal).delete('state');
    Y.applyUpdate(host.roomDoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(host.roomDoc)));
    expect(readTerminal(host.roomDoc)?.terminalId).toBe('term1');

    const first = host.shell();
    first.onExit(3);
    expect(readTerminal(host.roomDoc)).toBeNull();
    expect(host.terminal.backlog()).toContain(exitNotice(3));
    first.onOutput('late');
    host.terminal.send('ls');
    expect(host.written).toEqual([]);
    expect(() => {
      host.terminal.grant('ama');
    }).not.toThrow();

    await host.terminal.open();
    expect(readTerminal(host.roomDoc)?.terminalId).toBe('term2');
    expect(host.terminal.backlog()).toBe('');
    host.terminal.close();
    expect(host.stopped()).toBe(1);
    expect(readTerminal(host.roomDoc)).toBeNull();
    host.terminal.close();
    await host.terminal.open();
    host.terminal.dispose();
    host.terminal.dispose();
    expect(host.stopped()).toBe(2);
    await host.terminal.open();
  });

  it('caps how many people can type', async () => {
    const host = hostTerminal();
    await host.terminal.open();
    for (let index = 0; index < 50; index += 1) {
      host.terminal.grant(`guest${String(index)}`);
    }
    expect(() => {
      host.terminal.grant('one-more');
    }).toThrow('Too many people');
  });
});

describe('GuestTerminal', () => {
  it('shows the host’s output once, in order, and sends lines only when allowed', () => {
    const roomDoc = new Y.Doc();
    const fake = fakeClient({ host: 'host', ama: 'editor' });
    const terminal = new GuestTerminal({
      roomId: 'room',
      roomDoc,
      client: fake.client,
      userId: 'ama',
      hostUserId: 'host',
    });
    const seen: string[] = [];
    terminal.onOutput.on((chunk) => {
      seen.push(chunk);
    });
    const output = (from: string, terminalId: string, seq: number, chunk: string): void => {
      fake.onMessage.emit(
        message(
          from,
          'terminal-output',
          encodeFilePayload('terminal-output', { terminalId, seq, chunk }),
        ),
      );
    };
    terminal.send('ls');
    expect(fake.sent).toEqual([]);
    const state = {
      terminalId: 'term1',
      shell: 'bash',
      writers: [] as string[],
      paused: false,
      openedAt: 1,
    };
    roomDoc.getMap(ROOM_MAPS.terminal).set('state', state);
    output('host', 'term1', 1, 'a');
    output('host', 'term1', 1, 'a');
    output('mallory', 'term1', 2, 'fake');
    output('host', 'term1', 2, 'b');
    fake.onMessage.emit(message('host', 'terminal-output', new Uint8Array([1])));
    expect(seen).toEqual(['a', 'b']);
    expect(terminal.backlog()).toBe('ab');
    terminal.send('ls');
    expect(fake.sent).toEqual([]);
    roomDoc.getMap(ROOM_MAPS.terminal).set('state', { ...state, writers: ['ama'] });
    expect(terminal.canType()).toBe(true);
    terminal.send('ls');
    terminal.send('bad\nline');
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.to).toBe('host');
    expect(decodeFilePayload('terminal-input', fake.sent[0]?.payload ?? new Uint8Array())).toEqual({
      terminalId: 'term1',
      line: 'ls',
    });
    roomDoc.getMap(ROOM_MAPS.terminal).set('state', { ...state, terminalId: 'term2' });
    expect(terminal.backlog()).toBe('');
    output('host', 'term3', 1, 'c');
    expect(terminal.backlog()).toBe('c');
    expect(terminal.userId).toBe('ama');
    terminal.dispose();
    terminal.dispose();
  });
});

describe('the host shell', () => {
  it('picks the user’s shell, or cmd on Windows', () => {
    expect(shellCommand('linux', { SHELL: '/bin/zsh' })).toBe('/bin/zsh');
    expect(shellCommand('darwin', {})).toBe('/bin/sh');
    expect(shellCommand('win32', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' })).toBe(
      '"C:\\Windows\\system32\\cmd.exe" /Q /D',
    );
    expect(shellCommand('win32', {})).toBe('"cmd.exe" /Q /D');
    expect(shellName('linux', { SHELL: '/usr/bin/fish' })).toBe('fish');
    expect(shellName('win32', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' })).toBe('cmd.exe');
    expect(shellName('linux', {})).toBe('sh');
  });

  it('keeps one process reading lines from its input', async () => {
    const output: string[] = [];
    const exited = new Promise<number | null>((resolve) => {
      const shell = new RunProcess({
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
          "process.stdin.on('data', (data) => process.stdout.write('got ' + data))",
        )}`,
        cwd: '.',
        env: { ...process.env },
        masker,
        input: true,
        onOutput: (_stream, chunk) => {
          output.push(chunk);
          if (output.join('').includes('two ••••[API_KEY]')) {
            shell.stop();
          }
        },
        onExit: (exit) => {
          resolve(exit.code);
        },
      });
      expect(shell.write('one\n')).toBe(true);
      setTimeout(() => {
        shell.write(`two ${SECRET}\n`);
      }, 50);
    });
    await exited;
    expect(output.join('')).toContain('got one');
    expect(output.join('')).toContain('two ••••[API_KEY]');
    expect(output.join('')).not.toContain(SECRET);
  });
});

describe('terminal text', () => {
  it('warns plainly and formats lines', () => {
    expect(shellAccessWarning('Ama')).toContain('run any command on your computer as you');
    expect(terminalBanner('bash', 'your computer', true)).toContain('Lines you type run');
    expect(terminalBanner('bash', "Kofi's computer", false)).toContain('the host decides');
    expect(toTerminalText('a\nb\r\nc')).toBe('a\r\nb\r\nc');
    expect(echoLine('Ama', 'ls')).toBe('Ama$ ls\n');
    expect(exitNotice(null)).toContain('closed');
  });

  it('marks people who can type in the terminal', () => {
    const person: Person = {
      userId: 'ama',
      name: 'Ama',
      colorIndex: 0,
      role: 'editor',
      isSelf: false,
      filePath: null,
      typing: false,
      github: null,
      rttMs: null,
      canRun: true,
      canType: true,
      canDebug: false,
      isAi: false,
      suggesting: false,
      handRaised: false,
      followedByYou: false,
      followsYou: false,
    };
    expect(contextValueOf(person)).toBe('coedit.participant.editor.runner.terminal');
    expect(describePerson(person)).toContain('can use terminal');
  });
});
