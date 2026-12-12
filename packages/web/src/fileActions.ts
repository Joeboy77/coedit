import type { FsOperation } from '@coedit/core';
import { button, el } from './dom.js';
import { fileErrorText } from './tools/toolText.js';
import { HostRequestError, type WebGuest } from './webGuest.js';

export interface SelectedPath {
  readonly path: string;
  readonly isFolder: boolean;
}

type Mode = 'file' | 'dir' | 'rename' | 'delete';

const TITLES: Readonly<Record<Mode, string>> = {
  file: 'New file',
  dir: 'New folder',
  rename: 'Rename',
  delete: 'Delete',
};

export function parentOf(selected: SelectedPath | null): string {
  if (selected === null) {
    return '';
  }
  if (selected.isFolder) {
    return `${selected.path}/`;
  }
  return selected.path.slice(0, selected.path.lastIndexOf('/') + 1);
}

export function operationFor(
  mode: Mode,
  typed: string,
  selected: SelectedPath | null,
): FsOperation | null {
  const path = typed.trim().replace(/^\/+|\/+$/g, '');
  if (mode === 'delete') {
    return selected === null ? null : { op: 'delete', path: selected.path };
  }
  if (path.length === 0) {
    return null;
  }
  if (mode === 'rename') {
    return selected === null || selected.path === path
      ? null
      : { op: 'rename', from: selected.path, to: path };
  }
  return { op: 'create', path, kind: mode };
}

export class FileActions {
  readonly element = el('div', { className: 'file-actions' });
  private selected: SelectedPath | null = null;
  private mode: Mode | null = null;
  private readonly error = el('p', { className: 'error' });
  private readonly input = el('input');

  constructor(private readonly guest: WebGuest) {
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        void this.submit();
      } else if (event.key === 'Escape') {
        this.choose(null);
      }
    });
    this.render();
  }

  select(selected: SelectedPath | null): void {
    if (this.mode === null) {
      this.selected = selected;
      this.error.textContent = '';
      this.render();
    }
  }

  render(): void {
    this.element.hidden = !this.guest.canEdit || this.guest.meta.scopeKind === 'file';
    if (this.mode !== null) {
      return;
    }
    const action = (mode: Mode): HTMLButtonElement => {
      const made = button(TITLES[mode], () => {
        this.choose(mode);
      });
      made.disabled = (mode === 'rename' || mode === 'delete') && this.selected === null;
      return made;
    };
    this.element.replaceChildren(
      el(
        'div',
        { className: 'file-buttons' },
        action('file'),
        action('dir'),
        action('rename'),
        action('delete'),
      ),
      this.error,
    );
  }

  private choose(mode: Mode | null): void {
    this.mode = mode;
    this.error.textContent = '';
    if (mode === null) {
      this.render();
      return;
    }
    const path = this.selected?.path ?? '';
    this.input.value = mode === 'rename' ? path : parentOf(this.selected);
    this.input.setAttribute('aria-label', `${TITLES[mode]}: path in the shared folder`);
    this.element.replaceChildren(
      mode === 'delete'
        ? el('p', { text: `Delete ${path} from the host’s computer?` })
        : el('label', { text: TITLES[mode] }, this.input),
      el(
        'div',
        { className: 'file-buttons' },
        button(
          TITLES[mode],
          () => {
            void this.submit();
          },
          'button primary',
        ),
        button('Cancel', () => {
          this.choose(null);
        }),
      ),
      this.error,
    );
    if (mode !== 'delete') {
      this.input.focus();
    }
  }

  private async submit(): Promise<void> {
    const operation =
      this.mode === null ? null : operationFor(this.mode, this.input.value, this.selected);
    if (operation === null) {
      this.error.textContent = 'Enter a path.';
      return;
    }
    try {
      await this.guest.changeFiles(operation);
      if (operation.op !== 'create') {
        this.selected = null;
      }
      this.choose(null);
    } catch (error) {
      this.error.textContent = fileErrorText(
        error instanceof HostRequestError ? error.code : 'failed',
      );
    }
  }
}
