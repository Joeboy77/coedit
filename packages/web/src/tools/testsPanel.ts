import { failureTitle, resultsText, type Unsubscribe } from '@coedit/core';
import { button, el } from '../dom.js';
import { clockTime } from '../viewModel.js';
import type { ToolContext, ToolPanel } from './toolPanel.js';
import { failureLine } from './toolText.js';

export class TestsPanel implements ToolPanel {
  readonly id = 'tests';
  readonly label = 'Tests';
  readonly element = el('section', { className: 'tool tests' });
  private readonly summary = el('p', { className: 'note' });
  private readonly list = el('ul', { className: 'test-failures' });
  private readonly stops: Unsubscribe[] = [];

  constructor(
    private readonly context: ToolContext,
    private readonly onMarks: () => void,
  ) {
    this.element.append(this.summary, this.list);
    this.stops.push(
      context.guest.tests.onDidChange.on(() => {
        this.render();
        this.onMarks();
      }),
    );
  }

  badge(): string | null {
    const results = this.context.guest.tests.results();
    return results === null || results.failed === 0 ? null : String(results.failed);
  }

  render(): void {
    const results = this.context.guest.tests.results();
    this.summary.textContent =
      results === null
        ? 'The host has not shared any test results. They appear here when the host’s tests write a JUnit report.'
        : `${resultsText(results)} · ${clockTime(results.at)}`;
    const files = this.context.guest.files();
    this.list.replaceChildren(
      ...(results?.failures ?? []).map((failure) => {
        const path = failure.fileId === null ? null : (files.get(failure.fileId)?.path ?? null);
        const fileId = failure.fileId;
        return el(
          'li',
          {},
          fileId === null || path === null
            ? el('strong', { text: failureTitle(failure) })
            : button(
                failureTitle(failure),
                () => {
                  this.context.openAt(fileId, failure.line === null ? null : failure.line + 1);
                },
                'link',
              ),
          el('span', { className: 'meta', text: failureLine(failure, path) }),
          failure.message.length > 0 &&
            el('pre', { className: 'test-message', text: failure.message }),
        );
      }),
    );
  }

  dispose(): void {
    for (const stop of this.stops.splice(0)) {
      stop();
    }
  }
}
