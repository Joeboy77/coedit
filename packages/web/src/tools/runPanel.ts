import { commandDetail, stateLine, type Unsubscribe } from '@coedit/core';
import { button, el } from '../dom.js';
import type { ToolContext, ToolPanel } from './toolPanel.js';
import { appendCapped, stripAnsi } from './toolText.js';

export class RunPanel implements ToolPanel {
  readonly id = 'run';
  readonly label = 'Run';
  readonly element = el('section', { className: 'tool run' });
  private readonly outputs = new Map<string, string>();
  private readonly lastState = new Map<string, string>();
  private readonly list = el('ul', { className: 'run-list' });
  private readonly output = el('pre', { className: 'tool-output' });
  private readonly notice = el('p', { className: 'note' });
  private readonly stops: Unsubscribe[] = [];
  private selected: string | null = null;

  constructor(private readonly context: ToolContext) {
    const { runner } = context.guest;
    this.element.append(this.notice, this.list, this.output);
    this.stops.push(
      runner.onOutput.on((event) => {
        this.outputs.set(
          event.commandId,
          appendCapped(this.outputs.get(event.commandId) ?? '', stripAnsi(event.chunk)),
        );
        this.selected ??= event.commandId;
        if (this.selected === event.commandId) {
          this.renderOutput();
        }
      }),
      runner.onState.on((event) => {
        const line = stateLine(event.state, event.exitCode, context.nameOf(event.startedBy));
        this.lastState.set(event.commandId, line);
        if (event.state === 'running' && event.requested) {
          this.outputs.set(event.commandId, '');
          this.selected = event.commandId;
        }
        this.outputs.set(
          event.commandId,
          appendCapped(this.outputs.get(event.commandId) ?? '', `[${line}]\n`),
        );
        this.render();
      }),
      runner.onChange.on(() => {
        this.render();
      }),
    );
  }

  badge(): string | null {
    const running = [...this.context.guest.runner.commands().values()].filter(
      (command) => command.state === 'running',
    ).length;
    return running === 0 ? null : String(running);
  }

  render(): void {
    const { runner } = this.context.guest;
    const commands = [...runner.commands()];
    const canRun = runner.canRun();
    const available = runner.isAvailable();
    this.notice.textContent =
      commands.length === 0
        ? 'The host has not shared any commands.'
        : !available
          ? 'The host is away, so commands cannot run right now.'
          : canRun
            ? 'Commands run on the host’s computer. Known secret values are masked in the output.'
            : 'You can watch the output. Ask the host to allow you to run commands.';
    this.list.replaceChildren(
      ...commands.map(([commandId, command]) => {
        const running = command.state === 'running';
        const detail = commandDetail(command, this.context.nameOf(command.startedBy));
        const row = el(
          'li',
          { className: `run-command${this.selected === commandId ? ' current' : ''}` },
          button(
            command.label,
            () => {
              this.selected = commandId;
              this.render();
            },
            'link',
          ),
          el('span', { className: 'meta', text: detail }),
        );
        if (canRun && available) {
          row.append(
            running
              ? button('Stop', () => {
                  runner.stop(commandId);
                })
              : button(
                  'Run',
                  () => {
                    runner.start(commandId);
                  },
                  'button primary',
                ),
          );
        }
        row.title = command.command;
        return row;
      }),
    );
    this.renderOutput();
  }

  dispose(): void {
    for (const stop of this.stops.splice(0)) {
      stop();
    }
  }

  private renderOutput(): void {
    const selected = this.selected;
    const text = selected === null ? '' : (this.outputs.get(selected) ?? '');
    this.output.hidden = selected === null;
    this.output.textContent =
      text.length > 0
        ? text
        : selected === null
          ? ''
          : (this.lastState.get(selected) ?? 'No output yet.');
    this.output.scrollTop = this.output.scrollHeight;
  }
}
