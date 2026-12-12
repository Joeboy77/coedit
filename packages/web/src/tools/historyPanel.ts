import { decodeHistory, HistoryReplay, type HistoryFile } from '@coedit/core';
import { button, el } from '../dom.js';
import type { ToolContext, ToolPanel } from './toolPanel.js';

const COLORS = 8;

export class HistoryPanel implements ToolPanel {
  readonly id = 'history';
  readonly label = 'History';
  readonly element = el('section', { className: 'tool history' });
  private readonly notice = el('p', {
    className: 'note',
    text: 'See who wrote what and how each file changed, if the host is recording. The host is asked first.',
  });
  private readonly request = button(
    'Show the session history',
    () => {
      void this.load();
    },
    'button primary',
  );
  private readonly file = el('select');
  private readonly step = el('input');
  private readonly when = el('span', { className: 'meta' });
  private readonly controls = el(
    'p',
    { className: 'history-controls' },
    this.file,
    this.step,
    this.when,
  );
  private readonly text = el('pre', { className: 'tool-output history-text' });
  private readonly people = el('ul');
  private readonly view = el('div', {}, this.controls, this.text, this.people);
  private replay: HistoryReplay | null = null;
  private files: HistoryFile[] = [];
  private readonly colors = new Map<string, number>();
  private cancel: (() => void) | null = null;

  constructor(private readonly context: ToolContext) {
    this.file.setAttribute('aria-label', 'File');
    this.step.type = 'range';
    this.step.min = '0';
    this.step.setAttribute('aria-label', 'Point in time');
    this.file.addEventListener('change', () => {
      this.chooseFile();
    });
    this.step.addEventListener('input', () => {
      this.showStep();
    });
    this.view.hidden = true;
    this.element.append(this.request, this.notice, this.view);
  }

  badge(): string | null {
    return null;
  }

  render(): void {
    this.request.disabled = this.cancel !== null || !this.context.guest.hostPresent;
  }

  dispose(): void {
    this.cancel?.();
  }

  private async load(): Promise<void> {
    const { guest } = this.context;
    const asked = guest.requestHistory();
    this.cancel = asked.cancel;
    this.render();
    this.notice.textContent = `Waiting for ${guest.hostName} to agree…`;
    try {
      this.show(new HistoryReplay(decodeHistory(await asked.result)));
    } catch (error) {
      this.notice.textContent =
        error instanceof Error ? error.message : 'The host could not share the session history.';
    } finally {
      this.cancel = null;
      this.render();
    }
  }

  private show(replay: HistoryReplay): void {
    this.replay = replay;
    this.files = replay.files();
    const contributions = replay.contributions();
    this.colors.clear();
    for (const [index, { userId }] of contributions.entries()) {
      this.colors.set(userId, index % COLORS);
    }
    this.notice.textContent =
      this.files.length === 0
        ? 'Nothing was recorded yet.'
        : 'Move the slider to go back in time. Text is marked with the colour of the person who wrote it.';
    this.view.hidden = this.files.length === 0;
    this.file.replaceChildren(
      ...this.files.map((file) => {
        const option = el('option', { text: file.path });
        option.value = file.docId;
        return option;
      }),
    );
    this.people.replaceChildren(
      ...contributions.map((person) =>
        el(
          'li',
          {},
          el('span', {
            className: `dot coedit-color-${String(this.colors.get(person.userId) ?? 0)}`,
          }),
          el('span', {
            text: `${person.name}: +${String(person.linesAdded)} −${String(person.linesRemoved)} lines in ${String(person.files.length)} ${person.files.length === 1 ? 'file' : 'files'}`,
          }),
        ),
      ),
    );
    this.chooseFile();
  }

  private chooseFile(): void {
    const steps = this.files.find((file) => file.docId === this.file.value)?.steps.length ?? 1;
    this.step.max = String(steps - 1);
    this.step.value = this.step.max;
    this.showStep();
  }

  private showStep(): void {
    const index = Number(this.step.value);
    const step = this.files.find((file) => file.docId === this.file.value)?.steps[index];
    if (this.replay === null || step === undefined) {
      return;
    }
    const who = step.userId === null ? 'starting point' : this.replay.nameOf(step.userId);
    this.when.textContent = `${new Date(step.ts).toLocaleTimeString()}, ${who}`;
    this.text.replaceChildren(
      ...this.replay.frame(this.file.value, index).runs.map((run) =>
        el('span', {
          text: run.text,
          className:
            run.userId === null
              ? ''
              : `history-author coedit-color-${String(this.colors.get(run.userId) ?? 0)}`,
        }),
      ),
    );
  }
}
