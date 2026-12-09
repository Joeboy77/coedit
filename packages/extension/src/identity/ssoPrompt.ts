import * as vscode from 'vscode';
import type { SsoPrompt } from './ssoSignIn.js';

export const vscodeSsoPrompt: SsoPrompt = {
  open: async (url) => vscode.env.openExternal(vscode.Uri.parse(url, true)),
  wait: async (provider, work) =>
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Sign in with ${provider} in your browser to continue.`,
        cancellable: true,
      },
      (_progress, token) => work(() => token.isCancellationRequested),
    ),
};
