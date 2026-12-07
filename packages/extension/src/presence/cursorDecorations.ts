import * as vscode from 'vscode';
import { COLOR_INDEXES, cursorColorId, selectionColorId } from './colorIds.js';
import type { RemoteMarks } from './remoteMarks.js';

const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);
const NO_BREAK_SPACE = String.fromCharCode(0xa0);

interface ColorDecorations {
  readonly cursor: vscode.TextEditorDecorationType;
  readonly selection: vscode.TextEditorDecorationType;
  readonly label: vscode.TextEditorDecorationType;
}

function createColorDecorations(colorIndex: number): ColorDecorations {
  const color = new vscode.ThemeColor(cursorColorId(colorIndex));
  return {
    cursor: vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
      before: {
        contentText: ZERO_WIDTH_SPACE,
        border: '1px solid',
        borderColor: color,
        margin: '0 -1px 0 -1px',
      },
    }),
    selection: vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
      backgroundColor: new vscode.ThemeColor(selectionColorId(colorIndex)),
    }),
    label: vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
      after: {
        backgroundColor: color,
        color: '#FFFFFF',
        margin: '0 0 0 2px',
        fontWeight: '600',
      },
    }),
  };
}

export class CursorDecorations implements vscode.Disposable {
  private readonly byColor = new Map<number, ColorDecorations>(
    COLOR_INDEXES.map((index) => [index, createColorDecorations(index)]),
  );

  render(editor: vscode.TextEditor, marks: readonly RemoteMarks[]): void {
    const document = editor.document;
    const position = (offset: number): vscode.Position =>
      document.positionAt(Math.min(offset, document.getText().length));
    for (const [colorIndex, decorations] of this.byColor) {
      const ofColor = marks.filter((mark) => mark.colorIndex === colorIndex);
      editor.setDecorations(
        decorations.cursor,
        ofColor.flatMap((mark) =>
          mark.cursors.map((offset) => ({
            range: new vscode.Range(position(offset), position(offset)),
            hoverMessage: mark.name,
          })),
        ),
      );
      editor.setDecorations(
        decorations.selection,
        ofColor.flatMap((mark) =>
          mark.selections.map(
            (selection) => new vscode.Range(position(selection.start), position(selection.end)),
          ),
        ),
      );
      editor.setDecorations(
        decorations.label,
        ofColor.flatMap((mark) => {
          const head = mark.cursors[0];
          return mark.showLabel && head !== undefined
            ? [
                {
                  range: new vscode.Range(position(head), position(head)),
                  renderOptions: {
                    after: { contentText: `${NO_BREAK_SPACE}${mark.name}${NO_BREAK_SPACE}` },
                  },
                },
              ]
            : [];
        }),
      );
    }
  }

  clear(editor: vscode.TextEditor): void {
    this.render(editor, []);
  }

  dispose(): void {
    for (const decorations of this.byColor.values()) {
      decorations.cursor.dispose();
      decorations.selection.dispose();
      decorations.label.dispose();
    }
    this.byColor.clear();
  }
}
