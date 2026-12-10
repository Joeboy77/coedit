import { randomBytes } from 'node:crypto';
import { AI_ASKERS, type AiOutcome, type AiState, type Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import { z } from 'zod';
import { VIEW_IDS } from '../constants.js';
import type { HostSession } from '../session/hostSession.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from '../ui/commandIds.js';
import type { AiModel, AiModels } from './hostAi.js';
import {
  aiBanner,
  aiErrorText,
  aiJoinedText,
  ASKERS_TEXT,
  chatEntries,
  chatHtml,
  chatNote,
  fileEntries,
  INVITE_CHOICE,
  inviteWarning,
  NO_MODELS,
  type ChatView,
} from './aiText.js';

export const AI_CONTEXT = {
  present: 'coedit.ai.present',
  canAsk: 'coedit.ai.canAsk',
  direct: 'coedit.ai.direct',
} as const;

const fromChatSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('invite') }),
  z.object({ type: z.literal('review') }),
  z.object({ type: z.literal('ask'), text: z.string().min(1).max(4_000) }),
  z.object({ type: z.literal('file'), id: z.string().min(1).max(64), accept: z.boolean() }),
]);

export const vscodeModels: AiModels = {
  list: async () => {
    const models = await vscode.lm.selectChatModels();
    return models.map((model): AiModel => ({
      id: model.id,
      name: model.name,
      vendor: model.vendor,
      send: async function* (prompt, token) {
        const response = await model.sendRequest(
          [vscode.LanguageModelChatMessage.User(prompt)],
          {
            justification:
              'CoEdit sends requests from people in your session to the AI you invited.',
          },
          token,
        );
        for await (const piece of response.text) {
          yield piece;
        }
      },
    }));
  },
};

function isHost(session: Session | null): session is HostSession {
  return session?.role === 'host';
}

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export class SharedAi implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly disposables: { dispose(): unknown }[] = [];
  private readonly unsubscribeSessions: Unsubscribe;
  private readonly status: vscode.StatusBarItem;
  private stopSession: Unsubscribe | null = null;
  private bound: Session | null = null;
  private view: vscode.WebviewView | null = null;
  private lastAiId: string | null = null;
  private models: AiModels = vscodeModels;

  constructor(
    private readonly sessions: SessionManager,
    private readonly onError: (error: unknown) => void,
  ) {
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
    this.status.command = COMMAND_IDS.aiShowChat;
    this.disposables.push(
      this.status,
      vscode.window.registerWebviewViewProvider(VIEW_IDS.aiChat, this),
      vscode.commands.registerCommand(COMMAND_IDS.aiInvite, () => this.guard(() => this.invite())),
      vscode.commands.registerCommand(COMMAND_IDS.aiRemove, () =>
        this.guard(() => {
          this.requireHost().removeAi();
          return Promise.resolve();
        }),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.aiAsk, (text?: unknown) =>
        this.guard(() => this.ask(typeof text === 'string' ? text : undefined)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.aiToggleDirect, () =>
        this.guard(() => {
          const session = this.requireHost();
          const state = session.ai.state();
          if (state !== null) {
            session.ai.update({ direct: !state.direct });
          }
          return Promise.resolve();
        }),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.aiChooseAskers, () =>
        this.guard(() => this.chooseAskers()),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.aiReviewFileChanges, () =>
        this.guard(() => this.reviewFileChanges()),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.aiShowChat, () =>
        vscode.commands.executeCommand(`${VIEW_IDS.aiChat}.focus`),
      ),
    );
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.bind(session);
    });
    this.bind(sessions.current);
  }

  setModels(models: AiModels | null): void {
    this.models = models ?? vscodeModels;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const nonce = randomBytes(16).toString('base64url');
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = chatHtml(nonce, view.webview.cspSource);
    view.onDidDispose(() => {
      if (this.view === view) {
        this.view = null;
      }
    });
    view.webview.onDidReceiveMessage((raw: unknown) => {
      const message = fromChatSchema.safeParse(raw);
      if (!message.success) {
        return;
      }
      const data = message.data;
      switch (data.type) {
        case 'ready':
          this.refresh();
          return;
        case 'invite':
          void this.guard(() => this.invite());
          return;
        case 'review':
          void vscode.commands.executeCommand(COMMAND_IDS.reviewSuggestions);
          return;
        case 'ask':
          void this.guard(() => this.ask(data.text));
          return;
        case 'file':
          void this.guard(() => this.decide(data.id, data.accept));
          return;
      }
    });
  }

  async invite(): Promise<AiState | null> {
    const session = this.requireHost();
    const models = await this.models.list();
    if (models.length === 0) {
      void vscode.window.showWarningMessage(NO_MODELS);
      return null;
    }
    const picked =
      models.length === 1
        ? models[0]
        : (
            await vscode.window.showQuickPick(
              models.map((model) => ({ model, label: model.name, description: model.vendor })),
              { placeHolder: 'Choose the model to invite into the session' },
            )
          )?.model;
    if (picked === undefined) {
      return null;
    }
    const choice = await vscode.window.showWarningMessage(
      inviteWarning(picked.name),
      { modal: true },
      INVITE_CHOICE,
    );
    if (choice !== INVITE_CHOICE) {
      return null;
    }
    return session.inviteAi(picked);
  }

  async ask(given?: string): Promise<AiOutcome | null> {
    const session = this.require();
    if (session.ai.state() === null) {
      throw new Error(aiErrorText('no_ai'));
    }
    const text =
      given ??
      (await vscode.window.showInputBox({
        prompt: 'Ask the AI. It sees the file you are in and any shared file you name.',
        ignoreFocusOut: true,
      }));
    if (text === undefined || text.trim().length === 0) {
      return null;
    }
    const editor = vscode.window.activeTextEditor;
    const fileId = editor === undefined ? null : session.texts.fileIdAt(editor.document.uri);
    const lines =
      editor === undefined || fileId === null
        ? null
        : { start: editor.selection.start.line + 1, end: editor.selection.end.line + 1 };
    const outcome = await session.ai.ask({ text: text.trim(), fileId, lines });
    if (!outcome.ok) {
      void vscode.window.showWarningMessage(aiErrorText(outcome.error));
    }
    return outcome;
  }

  async decide(id: string, accept: boolean): Promise<AiOutcome> {
    const session = this.require();
    const outcome = await session.ai.decide(id, accept);
    if (!outcome.ok) {
      void vscode.window.showWarningMessage(
        outcome.error === 'failed'
          ? 'The change could not be made. The AI chat says why.'
          : aiErrorText(outcome.error),
      );
    }
    return outcome;
  }

  private async reviewFileChanges(): Promise<void> {
    const session = this.require();
    if (!session.ai.canReview()) {
      throw new Error('Only the host and editors who are not suggesting can review file changes.');
    }
    const entries = fileEntries(session.ai.files());
    if (entries.length === 0) {
      void vscode.window.showInformationMessage('The AI has no file changes waiting.');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      entries.map((entry) => ({
        entry,
        label: entry.label,
        detail: entry.preview.split('\n')[0] ?? '',
      })),
      { placeHolder: 'Choose a file change from the AI to review' },
    );
    if (picked === undefined) {
      return;
    }
    const choice = await vscode.window.showQuickPick(['Accept', 'Decline'], {
      placeHolder: picked.entry.label,
    });
    if (choice !== undefined) {
      await this.decide(picked.entry.id, choice === 'Accept');
    }
  }

  dispose(): void {
    this.unsubscribeSessions();
    this.stopSession?.();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private async chooseAskers(): Promise<void> {
    const session = this.requireHost();
    const state = session.ai.state();
    if (state === null) {
      throw new Error(aiErrorText('no_ai'));
    }
    const picked = await vscode.window.showQuickPick(
      AI_ASKERS.map((askers) => ({
        askers,
        label: ASKERS_TEXT[askers],
        description: askers === state.askers ? 'current' : '',
      })),
      { placeHolder: 'Who can ask the AI?' },
    );
    if (picked !== undefined) {
      session.ai.update({ askers: picked.askers });
    }
  }

  private bind(session: Session | null): void {
    this.stopSession?.();
    this.stopSession = null;
    this.bound = session;
    this.lastAiId = session?.ai.state()?.aiId ?? null;
    if (session !== null) {
      this.stopSession = session.ai.onDidChange.on(() => {
        this.changed(session);
      });
    }
    this.refresh();
  }

  private changed(session: Session): void {
    const state = session.ai.state();
    if (state !== null && state.aiId !== this.lastAiId) {
      void vscode.window
        .showInformationMessage(aiJoinedText(state, isHost(session)), 'Open AI Chat')
        .then((choice) => {
          if (choice !== undefined) {
            void vscode.commands.executeCommand(COMMAND_IDS.aiShowChat);
          }
        });
    }
    this.lastAiId = state?.aiId ?? null;
    this.refresh();
  }

  private refresh(): void {
    const session = this.bound;
    const state = session?.ai.state() ?? null;
    const canAsk = session !== null && state !== null && session.ai.canAsk();
    void vscode.commands.executeCommand('setContext', AI_CONTEXT.present, state !== null);
    void vscode.commands.executeCommand('setContext', AI_CONTEXT.canAsk, canAsk);
    void vscode.commands.executeCommand('setContext', AI_CONTEXT.direct, state?.direct === true);
    if (state === null) {
      this.status.hide();
    } else {
      this.status.text = `$(sparkle) ${state.name}${state.busy ? ' $(loading~spin)' : ''}`;
      this.status.tooltip = aiBanner(state);
      this.status.show();
    }
    const view: ChatView = {
      isHost: isHost(session),
      ai: state,
      canAsk,
      messages:
        session === null ? [] : chatEntries(session.ai.messages(), session.ai.userId, formatTime),
    };
    void this.view?.webview.postMessage({
      banner: state === null ? '' : aiBanner(state),
      messages: view.messages,
      canAsk,
      files: session === null || state === null ? [] : fileEntries(session.ai.files()),
      canReview: session !== null && state !== null && session.ai.canReview(),
      note: session === null ? 'Start or join a CoEdit session first.' : chatNote(view),
      invite: session !== null && isHost(session) && state === null,
    });
  }

  private require(): Session {
    const session = this.sessions.current;
    if (session === null) {
      throw new Error('Start or join a CoEdit session first.');
    }
    return session;
  }

  private requireHost(): HostSession {
    const session = this.sessions.current;
    if (!isHost(session)) {
      throw new Error('Only the host can manage the AI.');
    }
    return session;
  }

  private async guard(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.onError(error);
    }
  }
}
