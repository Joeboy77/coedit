import type { SharedFileEntry } from '../session/session.js';

export interface SharedNode {
  readonly path: string;
  readonly name: string;
  readonly kind: SharedFileEntry['kind'];
  readonly protected: boolean;
  readonly children: SharedNode[];
}

export function buildSharedTree(entries: readonly SharedFileEntry[]): SharedNode[] {
  const root: SharedNode[] = [];
  const byPath = new Map<string, SharedNode>();
  const nodeFor = (
    path: string,
    kind: SharedFileEntry['kind'],
    isProtected: boolean,
  ): SharedNode => {
    const known = byPath.get(path);
    if (known !== undefined) {
      return known;
    }
    const slash = path.lastIndexOf('/');
    const node: SharedNode = {
      path,
      name: path.slice(slash + 1),
      kind,
      protected: isProtected,
      children: [],
    };
    byPath.set(path, node);
    (slash === -1 ? root : nodeFor(path.slice(0, slash), 'dir', false).children).push(node);
    return node;
  };
  for (const entry of [...entries].sort((left, right) => left.path.length - right.path.length)) {
    const known = byPath.get(entry.path);
    if (known === undefined) {
      nodeFor(entry.path, entry.kind, entry.protected);
    }
  }
  const sort = (nodes: SharedNode[]): SharedNode[] => {
    nodes.sort((left, right) =>
      left.kind === 'dir' && right.kind !== 'dir'
        ? -1
        : left.kind !== 'dir' && right.kind === 'dir'
          ? 1
          : left.name.localeCompare(right.name),
    );
    for (const node of nodes) {
      sort(node.children);
    }
    return nodes;
  };
  return sort(root);
}
