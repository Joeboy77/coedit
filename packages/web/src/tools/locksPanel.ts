import {
  durationLabel,
  LOCK_DURATIONS_MINUTES,
  lineSpan,
  lockErrorText,
  lockPositions,
  type Lock,
  type LockOperation,
  type Unsubscribe,
} from '@coedit/core';
import { button, el } from '../dom.js';
import type { ToolContext, ToolPanel } from './toolPanel.js';

function lineAt(content: string, offset: number): number {
  return content.slice(0, offset).split('\n').length - 1;
}

export class LocksPanel implements ToolPanel {
  readonly id = 'locks';
  readonly label = 'Locks';
  readonly element = el('section', { className: 'tool locks' });
  private readonly notice = el('p', { className: 'note' });
  private readonly minutes = el('select');
  private readonly lock = button(
    'Lock the selected lines',
    () => {
      void this.lockSelection();
    },
    'button primary',
  );
  private readonly form = el('p', {}, this.lock, ' for ', this.minutes);
  private readonly list = el('ul');
  private readonly error = el('p', { className: 'error' });
  private readonly stops: Unsubscribe[] = [];

  constructor(private readonly context: ToolContext) {
    this.minutes.setAttribute('aria-label', 'How long to lock the lines for');
    for (const minutes of LOCK_DURATIONS_MINUTES) {
      const option = el('option', { text: durationLabel(minutes) });
      option.value = String(minutes);
      this.minutes.append(option);
    }
    this.element.append(this.form, this.error, this.notice, this.list);
    this.stops.push(
      context.guest.lockService.onDidChange.on(() => {
        this.render();
      }),
    );
  }

  badge(): string | null {
    const count = this.context.guest.lockService.locks().size;
    return count === 0 ? null : String(count);
  }

  render(): void {
    const { guest } = this.context;
    const locks = [...guest.lockService.locks()];
    this.form.hidden = !guest.canEdit;
    this.notice.textContent = guest.canEdit
      ? 'While lines are locked, only the person who locked them can change them.'
      : 'Only editors can lock lines.';
    this.list.replaceChildren(
      ...locks.map(([lockId, lock]) =>
        el(
          'li',
          {},
          button(
            this.describe(lock),
            () => {
              this.context.openAt(lock.fileId, (this.linesOf(lock)?.start ?? 0) + 1);
            },
            'link',
          ),
          el('span', {
            className: 'meta',
            text: `${lock.userId === guest.userId ? 'you' : lock.name}, until ${new Date(lock.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
          }),
          lock.userId === guest.userId &&
            button('Release', () => {
              void this.ask({ kind: 'release', lockId });
            }),
        ),
      ),
    );
  }

  dispose(): void {
    for (const stop of this.stops.splice(0)) {
      stop();
    }
  }

  private linesOf(lock: Lock): { readonly start: number; readonly end: number } | null {
    const text = this.context.guest.loadedText(lock.fileId);
    const range = this.context.guest.lockService.rangeOf(lock);
    if (text === null || range === null) {
      return null;
    }
    const content = text.toJSON();
    const last = range.to > range.from && content[range.to - 1] === '\n' ? range.to - 1 : range.to;
    return { start: lineAt(content, range.from), end: lineAt(content, last) };
  }

  private describe(lock: Lock): string {
    const path = this.context.guest.files().get(lock.fileId)?.path ?? 'a file';
    const lines = this.linesOf(lock);
    return lines === null ? path : `${path}, ${lineSpan(lines.start, lines.end)}`;
  }

  private async lockSelection(): Promise<void> {
    const selection = this.context.selectedLines();
    if (selection === null) {
      this.error.textContent = 'Open a text file and select the lines to lock first.';
      return;
    }
    await this.ask({
      kind: 'add',
      fileId: selection.fileId,
      ...lockPositions(selection.text, selection),
      minutes: Number(this.minutes.value),
    });
  }

  private async ask(operation: LockOperation): Promise<void> {
    this.error.textContent = '';
    this.lock.disabled = true;
    try {
      const outcome = await this.context.guest.lockService.request(operation);
      this.error.textContent = outcome.ok ? '' : lockErrorText(outcome.error);
    } catch (error) {
      this.error.textContent = error instanceof Error ? error.message : 'The host did not answer.';
    } finally {
      this.lock.disabled = false;
    }
  }
}
