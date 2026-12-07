import { realpath } from 'node:fs/promises';
import * as vscode from 'vscode';

export async function canonicalRoot(root: vscode.Uri): Promise<vscode.Uri> {
  if (root.scheme !== 'file') {
    return root;
  }
  try {
    return vscode.Uri.file(await realpath(root.fsPath));
  } catch {
    return root;
  }
}
