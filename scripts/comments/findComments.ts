import ts from 'typescript';

export interface CommentLocation {
  readonly line: number;
  readonly column: number;
  readonly text: string;
}

const scriptKinds: Readonly<Record<string, ts.ScriptKind>> = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
};

export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(scriptKinds));

function scriptKindFor(fileName: string): ts.ScriptKind {
  const extension = fileName.slice(fileName.lastIndexOf('.'));
  return scriptKinds[extension] ?? ts.ScriptKind.TS;
}

function isJsDocNode(node: ts.Node): boolean {
  return node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;
}

export function findComments(fileName: string, text: string): CommentLocation[] {
  const sourceFile = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(fileName),
  );
  const ranges = new Map<number, ts.CommentRange>();

  const collect = (found: readonly ts.CommentRange[] | undefined): void => {
    for (const range of found ?? []) {
      ranges.set(range.pos, range);
    }
  };

  const visit = (node: ts.Node): void => {
    collect(ts.getLeadingCommentRanges(text, node.pos));
    collect(ts.getTrailingCommentRanges(text, node.end));
    if (isJsDocNode(node)) {
      return;
    }
    for (const child of node.getChildren(sourceFile)) {
      visit(child);
    }
  };
  visit(sourceFile);

  return [...ranges.values()]
    .sort((first, second) => first.pos - second.pos)
    .map((range) => {
      const position = sourceFile.getLineAndCharacterOfPosition(range.pos);
      return {
        line: position.line + 1,
        column: position.character + 1,
        text: text.slice(range.pos, range.end),
      };
    });
}
