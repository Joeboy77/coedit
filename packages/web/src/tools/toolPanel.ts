import type * as Y from 'yjs';
import type { WebGuest } from '../webGuest.js';

export interface SelectedLines {
  readonly fileId: string;
  readonly text: Y.Text;
  readonly from: number;
  readonly to: number;
}

export interface ToolContext {
  readonly guest: WebGuest;
  readonly styleNonce: string | null;
  readonly portsOrigin: string | null;
  readonly openAt: (fileId: string, line: number | null) => void;
  readonly nameOf: (userId: string | null) => string | null;
  readonly openFileId: () => string | null;
  readonly cursorLine: () => number | null;
  readonly selectedLines: () => SelectedLines | null;
}

export interface ToolPanel {
  readonly id: string;
  readonly label: string;
  readonly element: HTMLElement;
  render(): void;
  badge(): string | null;
  dispose(): void;
}
