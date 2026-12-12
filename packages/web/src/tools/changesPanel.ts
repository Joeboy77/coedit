import { MergeView } from '@codemirror/merge';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  reviewPairs,
  reviewTitle,
  skippedSummary,
  type ReviewChanges,
  type ReviewPair,
} from '@coedit/core';
import { button, el } from '../dom.js';
import { languageOf, languageSupport } from '../languages.js';
import type { ToolContext, ToolPanel } from './toolPanel.js';

export class ChangesPanel implements ToolPanel {
  readonly id = 'changes';
  readonly label = 'Changes';
  readonly element = el('section', { className: 'tool changes' });
  private readonly notice = el('p', { className: 'note' });
  private readonly list = el('ul', { className: 'change-list' });
  private readonly diff = el('div', { className: 'diff' });
  private readonly request = button(
    'Show the host’s changes',
    () => {
      void this.load();
    },
    'button primary',
  );
  private changes: ReviewChanges | null = null;
  private merge: MergeView | null = null;
  private cancel: (() => void) | null = null;

  constructor(private readonly context: ToolContext) {
    this.notice.textContent =
      'See the host’s uncommitted changes to the shared files. The host is asked first.';
    this.element.append(this.request, this.notice, this.list, this.diff);
  }

  badge(): string | null {
    return null;
  }

  render(): void {
    this.request.disabled = this.cancel !== null || !this.context.guest.hostPresent;
  }

  dispose(): void {
    this.cancel?.();
    this.merge?.destroy();
  }

  private async load(): Promise<void> {
    const { guest } = this.context;
    const asked = guest.requestChanges();
    this.cancel = asked.cancel;
    this.render();
    this.notice.textContent = `Waiting for ${guest.hostName} to agree…`;
    try {
      this.changes = await asked.result;
      this.showList();
    } catch (error) {
      this.notice.textContent =
        error instanceof Error ? error.message : 'The host could not share their changes.';
    } finally {
      this.cancel = null;
      this.render();
    }
  }

  private showList(): void {
    const changes = this.changes;
    if (changes === null) {
      return;
    }
    const pairs = reviewPairs(changes);
    const skipped = skippedSummary(changes);
    this.notice.textContent =
      pairs.length === 0
        ? 'The host has no uncommitted changes to the shared files.'
        : `${reviewTitle(this.context.guest.hostName, changes)}.${skipped === null ? '' : ` ${skipped}`}`;
    this.list.replaceChildren(
      ...pairs.map((pair) =>
        el(
          'li',
          {},
          button(
            pair.currentIsLive ? pair.path : `${pair.path} (deleted)`,
            () => {
              void this.show(pair);
            },
            'link',
          ),
        ),
      ),
    );
  }

  private async show(pair: ReviewPair): Promise<void> {
    const { guest } = this.context;
    const entry = [...guest.files()].find(([, value]) => value.path === pair.path);
    let current = '';
    if (pair.currentIsLive && entry?.[1].kind === 'text' && !entry[1].protected) {
      try {
        current = (await guest.openText(entry[0])).toJSON();
      } catch {
        current = '';
      }
    }
    this.merge?.destroy();
    this.diff.replaceChildren(el('p', { className: 'meta', text: `${pair.path}: before ← → now` }));
    const extensions = [
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      languageSupport(languageOf(pair.path)),
      ...(this.context.styleNonce === null
        ? []
        : [EditorView.cspNonce.of(this.context.styleNonce)]),
    ];
    this.merge = new MergeView({
      a: { doc: pair.original, extensions },
      b: { doc: current, extensions },
      parent: this.diff,
      collapseUnchanged: { margin: 3, minSize: 6 },
    });
  }
}
