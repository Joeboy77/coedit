import * as vscode from 'vscode';
import { VIEW_IDS } from '../constants.js';

class EmptyTreeDataProvider implements vscode.TreeDataProvider<never> {
  getTreeItem(element: never): vscode.TreeItem {
    return element;
  }

  getChildren(): never[] {
    return [];
  }
}

export function registerSidebar(): vscode.Disposable[] {
  return Object.values(VIEW_IDS).map((viewId) =>
    vscode.window.registerTreeDataProvider(viewId, new EmptyTreeDataProvider()),
  );
}
