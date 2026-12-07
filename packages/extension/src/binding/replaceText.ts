import type * as Y from 'yjs';
import { diffEdits } from './textEdits.js';

export function replaceText(text: Y.Text, next: string, origin: unknown): boolean {
  const current = text.toJSON();
  if (current === next) {
    return false;
  }
  const edits = diffEdits(current, next);
  const doc = text.doc;
  const apply = (): void => {
    for (const edit of [...edits].reverse()) {
      if (edit.deleteLength > 0) {
        text.delete(edit.offset, edit.deleteLength);
      }
      if (edit.insertText.length > 0) {
        text.insert(edit.offset, edit.insertText);
      }
    }
  };
  if (doc === null) {
    apply();
  } else {
    doc.transact(apply, origin);
  }
  return true;
}
