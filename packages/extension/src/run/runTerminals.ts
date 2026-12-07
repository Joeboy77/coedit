import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { Session } from '../session/session.js';
import type { RunService, RunStateEvent } from './runService.js';
import { stateLine, toTerminal } from './runText.js';

interface SharedTerminal {
  readonly terminal: vscode.Terminal;
  readonly output: vscode.EventEmitter<string>;
  readonly pending: string[];
  opened: boolean;
}

const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

export class RunTerminals implements vscode.Disposable {
  private readonly terminals = new Map<string, SharedTerminal>();
  private readonly unsubscribes: Unsubscribe[];
  private readonly closing: vscode.Disposable;

  constructor(
    private readonly service: RunService,
    private readonly nameOf: (userId: string) => string,
  ) {
    this.unsubscribes = [
      service.onOutput.on((event) => {
        this.write(event.commandId, toTerminal(event.chunk));
      }),
      service.onState.on((event) => {
        this.onState(event);
      }),
    ];
    this.closing = vscode.window.onDidCloseTerminal((closed) => {
      for (const [commandId, shared] of this.terminals) {
        if (shared.terminal === closed) {
          shared.output.dispose();
          this.terminals.delete(commandId);
        }
      }
    });
  }

  show(commandId: string): void {
    this.terminalFor(commandId).terminal.show(false);
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.closing.dispose();
    for (const shared of this.terminals.values()) {
      shared.output.dispose();
    }
    this.terminals.clear();
  }

  private onState(event: RunStateEvent): void {
    const label = this.service.commands().get(event.commandId)?.label ?? event.commandId;
    if (event.state === 'denied' || event.state === 'unavailable') {
      if (event.requested) {
        void vscode.window.showWarningMessage(`${label}: ${stateLine(event.state, null, null)}.`);
      }
      return;
    }
    const by =
      event.startedBy === null || event.startedBy === this.service.selfId
        ? null
        : this.nameOf(event.startedBy);
    const shared = this.terminals.get(event.commandId);
    if (event.state === 'running' && (shared === undefined || event.requested)) {
      this.terminalFor(event.commandId).terminal.show(!event.requested);
    }
    this.write(
      event.commandId,
      `${DIM}[CoEdit] ${stateLine(event.state, event.exitCode, by)}${RESET}\r\n`,
    );
  }

  private write(commandId: string, text: string): void {
    const shared = this.terminalFor(commandId);
    if (shared.opened) {
      shared.output.fire(text);
    } else {
      shared.pending.push(text);
    }
  }

  private terminalFor(commandId: string): SharedTerminal {
    const existing = this.terminals.get(commandId);
    if (existing !== undefined) {
      return existing;
    }
    const output = new vscode.EventEmitter<string>();
    const label = this.service.commands().get(commandId)?.label ?? commandId;
    const created: SharedTerminal = {
      output,
      pending: [],
      opened: false,
      terminal: vscode.window.createTerminal({
        name: `CoEdit: ${label}`,
        pty: {
          onDidWrite: output.event,
          open: () => {
            created.opened = true;
            for (const text of created.pending.splice(0)) {
              output.fire(text);
            }
          },
          close: () => undefined,
          handleInput: (data: string) => {
            if (data === '\x03' && this.service.canRun()) {
              this.service.stop(commandId);
            }
          },
        },
      }),
    };
    this.terminals.set(commandId, created);
    return created;
  }
}

export function followSessions(onDidChange: {
  on(listener: (session: Session | null) => void): Unsubscribe;
}): vscode.Disposable {
  let current: { session: Session; terminals: RunTerminals } | null = null;
  const stop = onDidChange.on((session) => {
    if (current?.session === session) {
      return;
    }
    current?.terminals.dispose();
    current =
      session === null
        ? null
        : {
            session,
            terminals: new RunTerminals(
              session.runs,
              (userId) =>
                session.presence.people().find((person) => person.userId === userId)?.name ??
                'someone',
            ),
          };
  });
  return new vscode.Disposable(() => {
    stop();
    current?.terminals.dispose();
    current = null;
  });
}
