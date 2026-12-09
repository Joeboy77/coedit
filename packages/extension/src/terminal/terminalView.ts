import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { Person } from '../presence/person.js';
import type { HostSession } from '../session/hostSession.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from '../ui/commandIds.js';
import type { TerminalService } from './terminalService.js';
import {
  CANNOT_TYPE_NOTICE,
  SHELL_ACCESS_CHOICE,
  shellAccessWarning,
  terminalBanner,
  toTerminalText,
} from './terminalText.js';

export const SHARED_TERMINAL_NAME = 'CoEdit Shared Terminal';

const ESCAPE = String.fromCharCode(0x1b);
const BACKSPACE = String.fromCharCode(0x7f);
const CONTROL_C = String.fromCharCode(0x03);
const CLEAR_LINE = `\r${ESCAPE}[2K`;

function isHost(session: Session | null): session is HostSession {
  return session?.role === 'host';
}

function isPerson(value: unknown): value is Person {
  return (
    typeof value === 'object' &&
    value !== null &&
    'userId' in value &&
    'isSelf' in value &&
    'name' in value
  );
}

export class SharedTerminalPty implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<undefined>();
  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;
  private line = '';
  private warned = false;
  private stops: Unsubscribe[] = [];

  constructor(
    private readonly service: TerminalService,
    private readonly computer: () => string,
  ) {}

  open(): void {
    const state = this.service.state();
    this.write(
      terminalBanner(state?.shell ?? 'shell', this.computer(), this.service.canType()) +
        this.service.backlog(),
    );
    this.stops = [
      this.service.onOutput.on((chunk) => {
        this.output(chunk);
      }),
      this.service.onDidChange.on(() => {
        if (this.service.canType()) {
          this.warned = false;
        }
      }),
    ];
  }

  close(): void {
    for (const stop of this.stops) {
      stop();
    }
    this.stops = [];
  }

  handleInput(data: string): void {
    if (data.startsWith(ESCAPE)) {
      return;
    }
    for (const character of data) {
      this.key(character);
    }
  }

  end(): void {
    this.close();
    this.closeEmitter.fire(undefined);
  }

  private key(character: string): void {
    if (character === '\r' || character === '\n') {
      if (!this.allowed()) {
        return;
      }
      const line = this.line;
      this.line = '';
      this.writeEmitter.fire(CLEAR_LINE);
      this.service.send(line);
      return;
    }
    if (character === BACKSPACE || character === '\b') {
      if (this.line.length > 0) {
        this.line = this.line.slice(0, -1);
        this.writeEmitter.fire('\b \b');
      }
      return;
    }
    if (character === CONTROL_C) {
      this.line = '';
      this.writeEmitter.fire('^C\r\n');
      return;
    }
    if (character < ' ' || !this.allowed()) {
      return;
    }
    this.line += character;
    this.writeEmitter.fire(character);
  }

  private allowed(): boolean {
    if (this.service.canType()) {
      return true;
    }
    this.line = '';
    if (!this.warned) {
      this.warned = true;
      this.write(CANNOT_TYPE_NOTICE);
    }
    return false;
  }

  private output(chunk: string): void {
    if (this.line.length === 0) {
      this.write(chunk);
      return;
    }
    this.writeEmitter.fire(CLEAR_LINE);
    this.write(chunk);
    this.writeEmitter.fire(this.line);
  }

  private write(text: string): void {
    this.writeEmitter.fire(toTerminalText(text));
  }
}

export class SharedTerminals implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly unsubscribeSessions: Unsubscribe;
  private stopSession: Unsubscribe | null = null;
  private shown: { terminal: vscode.Terminal; pty: SharedTerminalPty } | null = null;
  private wasOpen = false;
  private couldType = false;

  constructor(
    private readonly sessions: SessionManager,
    private readonly onError: (error: unknown) => void,
  ) {
    this.disposables.push(
      vscode.window.onDidCloseTerminal((terminal) => {
        if (this.shown?.terminal === terminal) {
          this.shown.pty.close();
          this.shown = null;
        }
      }),
      vscode.commands.registerCommand(COMMAND_IDS.openSharedTerminal, () =>
        this.guard(() => this.open()),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.closeSharedTerminal, () =>
        this.guard(() => {
          this.close();
          return Promise.resolve();
        }),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.allowTerminal, (item: unknown) =>
        this.guard(() => this.allow(item)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.disallowTerminal, (item: unknown) =>
        this.guard(() => this.disallow(item)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.takeTerminalControl, () =>
        this.guard(() => {
          this.requireHost().terminal.setPaused(true);
          return Promise.resolve();
        }),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.giveTerminalControl, () =>
        this.guard(() => {
          this.requireHost().terminal.setPaused(false);
          return Promise.resolve();
        }),
      ),
    );
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.bind(session);
    });
    this.bind(sessions.current);
  }

  get terminal(): vscode.Terminal | null {
    return this.shown?.terminal ?? null;
  }

  async open(): Promise<vscode.Terminal | null> {
    const session = this.sessions.current;
    if (session === null) {
      throw new Error('Start or join a CoEdit session first.');
    }
    if (isHost(session)) {
      await session.terminal.open();
    } else if (session.terminal.state() === null) {
      void vscode.window.showInformationMessage('The host has not opened a shared terminal.');
      return null;
    }
    return this.show(session);
  }

  close(): void {
    this.requireHost().terminal.close();
  }

  dispose(): void {
    this.unsubscribeSessions();
    this.stopSession?.();
    this.disposeShown();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private show(session: Session): vscode.Terminal {
    if (this.shown === null) {
      const pty = new SharedTerminalPty(session.terminal, () =>
        isHost(session)
          ? 'your computer'
          : `${session.presence.people().find((person) => person.role === 'host')?.name ?? 'the host'}'s computer`,
      );
      const terminal = vscode.window.createTerminal({
        name: SHARED_TERMINAL_NAME,
        pty,
        iconPath: new vscode.ThemeIcon('terminal'),
      });
      this.shown = { terminal, pty };
    }
    this.shown.terminal.show();
    return this.shown.terminal;
  }

  private async allow(item: unknown): Promise<void> {
    const session = this.requireHost();
    const person = await this.target(session, item, false);
    if (person === null) {
      return;
    }
    if (session.roleOf(person.userId) === 'viewer') {
      throw new Error(`${person.name} is a viewer. Make them an editor before letting them type.`);
    }
    const choice = await vscode.window.showWarningMessage(
      shellAccessWarning(person.name),
      { modal: true },
      SHELL_ACCESS_CHOICE,
    );
    if (choice !== SHELL_ACCESS_CHOICE) {
      return;
    }
    await session.terminal.open();
    session.terminal.grant(person.userId);
    this.show(session);
  }

  private async disallow(item: unknown): Promise<void> {
    const session = this.requireHost();
    const person = await this.target(session, item, true);
    if (person !== null) {
      session.terminal.revoke(person.userId);
    }
  }

  private async target(
    session: HostSession,
    item: unknown,
    granted: boolean,
  ): Promise<Person | null> {
    if (isPerson(item) && !item.isSelf) {
      return item;
    }
    const items = session.presence
      .people()
      .filter((person) => !person.isSelf && person.canType === granted && person.role !== 'viewer')
      .map((person) => ({ person, label: person.name, description: person.role }));
    if (items.length === 0) {
      void vscode.window.showInformationMessage(
        granted
          ? 'Nobody else can type in the shared terminal.'
          : 'There is no editor to allow. Viewers cannot use the terminal.',
      );
      return null;
    }
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: granted
        ? 'Stop someone typing in the shared terminal'
        : 'Let someone type in the shared terminal',
    });
    return picked?.person ?? null;
  }

  private bind(session: Session | null): void {
    this.stopSession?.();
    this.stopSession = null;
    this.disposeShown();
    this.wasOpen = false;
    this.couldType = false;
    if (session === null) {
      return;
    }
    this.wasOpen = session.terminal.state() !== null;
    this.couldType = session.terminal.canType();
    this.stopSession = session.terminal.onDidChange.on(() => {
      this.changed(session);
    });
  }

  private changed(session: Session): void {
    const open = session.terminal.state() !== null;
    const canType = session.terminal.canType();
    if (!isHost(session)) {
      const host =
        session.presence.people().find((person) => person.role === 'host')?.name ?? 'The host';
      if (open && !this.wasOpen) {
        void vscode.window
          .showInformationMessage(`${host} opened a shared terminal.`, 'Show Terminal')
          .then((choice) => {
            if (choice !== undefined && session.terminal.state() !== null) {
              this.show(session);
            }
          });
      } else if (open && canType && !this.couldType) {
        void vscode.window.showInformationMessage(
          `${host} let you type in the shared terminal. Commands run on their computer.`,
        );
      }
    }
    this.wasOpen = open;
    this.couldType = canType;
  }

  private disposeShown(): void {
    const shown = this.shown;
    this.shown = null;
    if (shown !== null) {
      shown.pty.close();
      shown.terminal.dispose();
    }
  }

  private requireHost(): HostSession {
    const session = this.sessions.current;
    if (!isHost(session)) {
      throw new Error('Only the host can manage the shared terminal.');
    }
    return session;
  }

  private async guard(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.onError(error);
    }
  }
}
