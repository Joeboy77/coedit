import type { ManifestEntry } from '@coedit/core';

export interface TreeNode {
  readonly name: string;
  readonly path: string;
  readonly fileId: string | null;
  readonly entry: ManifestEntry | null;
  readonly children: TreeNode[];
}

export function notebookNotice(path: string): string {
  return `${path} is a notebook. Notebooks are edited together in VS Code, so join from VS Code to open it.`;
}

export type Openability = 'editable' | 'read_only' | 'protected' | 'binary' | 'notebook';

export function openability(entry: ManifestEntry, canEdit: boolean): Openability {
  if (entry.protected) {
    return 'protected';
  }
  if (entry.kind === 'binary') {
    return 'binary';
  }
  if (entry.kind === 'notebook') {
    return 'notebook';
  }
  return entry.readOnly || !canEdit ? 'read_only' : 'editable';
}

function sortNodes(nodes: TreeNode[]): TreeNode[] {
  nodes.sort((first, second) => {
    const firstDir = first.fileId === null;
    const secondDir = second.fileId === null;
    if (firstDir !== secondDir) {
      return firstDir ? -1 : 1;
    }
    return first.name.localeCompare(second.name);
  });
  for (const node of nodes) {
    sortNodes(node.children);
  }
  return nodes;
}

export function buildTree(manifest: ReadonlyMap<string, ManifestEntry>): TreeNode[] {
  const root: TreeNode[] = [];
  const directories = new Map<string, TreeNode>();
  const directory = (path: string): TreeNode[] => {
    if (path === '') {
      return root;
    }
    const existing = directories.get(path);
    if (existing !== undefined) {
      return existing.children;
    }
    const slash = path.lastIndexOf('/');
    const node: TreeNode = {
      name: path.slice(slash + 1),
      path,
      fileId: null,
      entry: null,
      children: [],
    };
    directories.set(path, node);
    directory(slash === -1 ? '' : path.slice(0, slash)).push(node);
    return node.children;
  };
  for (const [fileId, entry] of manifest) {
    if (entry.kind === 'dir') {
      directory(entry.path);
      continue;
    }
    const slash = entry.path.lastIndexOf('/');
    directory(slash === -1 ? '' : entry.path.slice(0, slash)).push({
      name: entry.path.slice(slash + 1),
      path: entry.path,
      fileId,
      entry,
      children: [],
    });
  }
  return sortNodes(root);
}
