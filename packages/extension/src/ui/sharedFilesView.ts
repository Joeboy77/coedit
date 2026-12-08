import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { SessionManager } from '../session/sessionManager.js';
import { buildSharedTree, type SharedNode } from './sharedTree.js';

export class SharedFilesView implements vscode.TreeDataProvider<SharedNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly unsubscribeSessions: Unsubscribe;
  private unsubscribeShared: Unsubscribe | null = null;
  private roots: SharedNode[] = [];

  constructor(private readonly sessions: SessionManager) {
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.unsubscribeShared?.();
      this.unsubscribeShared =
        session?.onDidChangeShared.on(() => {
          this.refresh();
        }) ?? null;
      this.refresh();
    });
  }

  get topLevel(): readonly SharedNode[] {
    return this.roots;
  }

  getTreeItem(node: SharedNode): vscode.TreeItem {
    const isDir = node.kind === 'dir';
    const item = new vscode.TreeItem(
      node.name,
      isDir
        ? this.roots.length === 1 || this.roots.includes(node)
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = node.path;
    item.tooltip = node.path;
    const session = this.sessions.current;
    if (node.protected) {
      item.iconPath = new vscode.ThemeIcon('lock');
      item.description = 'protected, stays on the host';
      return item;
    }
    if (session !== null) {
      item.resourceUri = session.uriOfPath(node.path);
    }
    if (!isDir && session !== null) {
      item.command = {
        command: 'vscode.open',
        title: 'Open',
        arguments: [session.uriOfPath(node.path)],
      };
      if (node.kind === 'binary') {
        item.description = 'read-only';
      }
    }
    return item;
  }

  getChildren(node?: SharedNode): SharedNode[] {
    return node === undefined ? this.roots : node.children;
  }

  dispose(): void {
    this.unsubscribeShared?.();
    this.unsubscribeSessions();
    this.changed.dispose();
  }

  private refresh(): void {
    this.roots = buildSharedTree(this.sessions.current?.sharedEntries() ?? []);
    this.changed.fire(undefined);
  }
}
