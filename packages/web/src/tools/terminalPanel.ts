import { MAX_TERMINAL_LINE, type Unsubscribe } from '@coedit/core';
import { el } from '../dom.js';
import type { ToolContext, ToolPanel } from './toolPanel.js';
import { appendCapped, stripAnsi, terminalNotice } from './toolText.js';

export class TerminalPanel implements ToolPanel {
  readonly id = 'terminal';
  readonly label = 'Terminal';
  readonly element = el('section', { className: 'tool terminal' });
  private readonly notice = el('p', { className: 'note' });
  private readonly output = el('pre', { className: 'tool-output terminal-output' });
  private readonly input = el('input', { className: 'terminal-input' });
  private readonly stops: Unsubscribe[] = [];
  private text = '';
  private terminalId: string | null = null;

  constructor(private readonly context: ToolContext) {
    const { terminal } = context.guest;
    this.input.maxLength = MAX_TERMINAL_LINE;
    this.input.spellcheck = false;
    this.input.autocomplete = 'off';
    this.input.placeholder = 'Type a command and press Enter';
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        const line = this.input.value;
        this.input.value = '';
        terminal.send(line);
      }
    });
    this.element.append(this.notice, this.output, this.input);
    this.text = stripAnsi(terminal.backlog());
    this.terminalId = terminal.state()?.terminalId ?? null;
    this.stops.push(
      terminal.onOutput.on((chunk) => {
        this.text = appendCapped(this.text, stripAnsi(chunk));
        this.renderOutput();
      }),
      terminal.onDidChange.on(() => {
        this.render();
      }),
    );
  }

  badge(): string | null {
    return this.context.guest.terminal.state() === null ? null : '●';
  }

  render(): void {
    const { terminal } = this.context.guest;
    const state = terminal.state();
    if (state !== null && state.terminalId !== this.terminalId) {
      this.terminalId = state.terminalId;
      this.text = stripAnsi(terminal.backlog());
    }
    const canType = state !== null && terminal.canType();
    this.notice.textContent =
      state === null
        ? 'The host has not opened a shared terminal.'
        : `${state.shell} on the host’s computer. ${terminalNotice(canType, state.paused)}`;
    this.input.hidden = !canType;
    this.input.disabled = !canType;
    this.renderOutput();
  }

  dispose(): void {
    for (const stop of this.stops.splice(0)) {
      stop();
    }
  }

  private renderOutput(): void {
    this.output.textContent = this.text;
    this.output.hidden = this.text.length === 0;
    this.output.scrollTop = this.output.scrollHeight;
  }
}
