import {
  DEBUG_ACTIONS,
  debugErrorText,
  debugStatusText,
  HIDDEN_VARIABLES,
  stoppedFrame,
  type DebugAction,
  type DebugOutcome,
  type Unsubscribe,
} from '@coedit/core';
import { button, el } from '../dom.js';
import type { ToolContext, ToolPanel } from './toolPanel.js';
import { appendCapped, stripAnsi } from './toolText.js';

const ACTION_LABELS: Readonly<Record<DebugAction, string>> = {
  continue: 'Continue',
  next: 'Step over',
  stepIn: 'Step into',
  stepOut: 'Step out',
  pause: 'Pause',
};

export class DebugPanel implements ToolPanel {
  readonly id = 'debug';
  readonly label = 'Debug';
  readonly element = el('section', { className: 'tool debug' });
  private readonly status = el('p', { className: 'note' });
  private readonly actions = el('div', { className: 'actions' });
  private readonly error = el('p', { className: 'error' });
  private readonly frames = el('ol', { className: 'debug-frames' });
  private readonly scopes = el('div', { className: 'debug-scopes' });
  private readonly breakpoints = el('ul', { className: 'debug-breakpoints' });
  private readonly console = el('pre', { className: 'tool-output' });
  private readonly followBox = el('input');
  private readonly stops: Unsubscribe[] = [];
  private text = '';
  private lastStop = '';

  constructor(
    private readonly context: ToolContext,
    private readonly onMarks: () => void,
  ) {
    const { debug } = context.guest;
    this.followBox.type = 'checkbox';
    this.followBox.checked = true;
    this.text = stripAnsi(debug.backlog());
    this.element.append(
      this.status,
      el('label', { className: 'follow-debugger' }, this.followBox, 'Follow the debugger'),
      this.actions,
      this.error,
      el('h3', { text: 'Call stack' }),
      this.frames,
      this.scopes,
      el('h3', { text: 'Breakpoints' }),
      this.breakpoints,
      el('h3', { text: 'Debug console' }),
      this.console,
    );
    this.stops.push(
      debug.onOutput.on((chunk) => {
        this.text = appendCapped(this.text, stripAnsi(chunk));
        this.renderConsole();
      }),
      debug.onDidChange.on(() => {
        this.render();
        this.onMarks();
        this.followStop();
      }),
    );
  }

  get following(): boolean {
    return this.followBox.checked;
  }

  badge(): string | null {
    const state = this.context.guest.debug.state();
    return state === null ? null : state.status === 'stopped' ? '⏸' : '●';
  }

  render(): void {
    const { debug } = this.context.guest;
    const state = debug.state();
    const canDebug = debug.canDebug();
    this.status.textContent =
      state === null
        ? 'Nothing is being debugged on the host right now.'
        : `${state.name}: ${debugStatusText(state)}.${canDebug ? '' : ' Ask the host to let you control debugging.'}`;
    this.actions.replaceChildren();
    if (state !== null && canDebug) {
      const stopped = state.status === 'stopped';
      for (const action of DEBUG_ACTIONS) {
        if ((action === 'pause') === stopped) {
          continue;
        }
        this.actions.append(
          button(ACTION_LABELS[action], () => {
            this.run(debug.request({ kind: 'step', sessionId: state.sessionId, action }));
          }),
        );
      }
    }
    if (canDebug) {
      this.actions.append(
        button('Toggle breakpoint at cursor', () => {
          this.toggleBreakpoint();
        }),
      );
    }
    const files = this.context.guest.files();
    this.frames.replaceChildren(
      ...(state?.status === 'stopped' ? state.frames : []).map((frame) => {
        const path = frame.fileId === null ? null : (files.get(frame.fileId)?.path ?? null);
        const where = path === null ? 'not shared' : `${path}:${String(frame.line)}`;
        const fileId = frame.fileId;
        return el(
          'li',
          {},
          fileId === null || path === null
            ? el('span', { text: `${frame.name} (${where})` })
            : button(
                `${frame.name} (${where})`,
                () => {
                  this.context.openAt(fileId, frame.line);
                },
                'link',
              ),
        );
      }),
    );
    this.scopes.replaceChildren();
    if (state?.status === 'stopped') {
      if (state.hidden) {
        this.scopes.append(el('p', { className: 'note', text: HIDDEN_VARIABLES }));
      }
      for (const scope of state.scopes) {
        this.scopes.append(
          el('h3', { text: scope.name }),
          el(
            'dl',
            { className: 'debug-variables' },
            ...scope.variables.flatMap((variable) => [
              el('dt', { text: variable.name, title: variable.type ?? '' }),
              el('dd', { text: variable.value }),
            ]),
          ),
        );
        if (scope.more) {
          this.scopes.append(el('p', { className: 'note', text: 'More variables are not shown.' }));
        }
      }
    }
    this.breakpoints.replaceChildren(
      ...debug.breakpoints().map((breakpoint) => {
        const path = files.get(breakpoint.fileId)?.path ?? 'unknown file';
        const item = el(
          'li',
          {},
          button(
            `${path}:${String(breakpoint.line)}${breakpoint.enabled ? '' : ' (disabled)'}${breakpoint.conditional ? ' (conditional)' : ''}`,
            () => {
              this.context.openAt(breakpoint.fileId, breakpoint.line);
            },
            'link',
          ),
        );
        if (canDebug) {
          item.append(
            button('Remove', () => {
              this.run(
                debug.request({
                  kind: 'remove-breakpoint',
                  fileId: breakpoint.fileId,
                  line: breakpoint.line,
                }),
              );
            }),
          );
        }
        return item;
      }),
    );
    this.renderConsole();
  }

  dispose(): void {
    for (const stop of this.stops.splice(0)) {
      stop();
    }
  }

  private followStop(): void {
    const state = this.context.guest.debug.state();
    const frame = stoppedFrame(state);
    const key =
      state === null || frame === null
        ? ''
        : `${state.sessionId}:${frame.fileId ?? ''}:${String(frame.line)}:${String(state.frames.length)}`;
    if (key === this.lastStop) {
      return;
    }
    this.lastStop = key;
    if (frame?.fileId !== null && frame !== null && this.following) {
      this.context.openAt(frame.fileId, frame.line);
    }
  }

  private toggleBreakpoint(): void {
    const fileId = this.context.openFileId();
    const line = this.context.cursorLine();
    if (fileId === null || line === null) {
      this.error.textContent = 'Open a shared file and put the cursor on a line first.';
      return;
    }
    const { debug } = this.context.guest;
    const exists = debug
      .breakpoints()
      .some((breakpoint) => breakpoint.fileId === fileId && breakpoint.line === line);
    this.run(
      debug.request({ kind: exists ? 'remove-breakpoint' : 'add-breakpoint', fileId, line }),
    );
  }

  private run(work: Promise<DebugOutcome>): void {
    this.error.textContent = '';
    work.then(
      (outcome) => {
        if (!outcome.ok) {
          this.error.textContent = debugErrorText(outcome.error);
        }
      },
      (failure: unknown) => {
        this.error.textContent =
          failure instanceof Error ? failure.message : 'The host did not answer.';
      },
    );
  }

  private renderConsole(): void {
    this.console.textContent = this.text;
    this.console.hidden = this.text.length === 0;
    this.console.scrollTop = this.console.scrollHeight;
  }
}
