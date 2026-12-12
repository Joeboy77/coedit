import { performance } from 'node:perf_hooks';
import { filePendingStore } from './guest/pendingFiles.js';
import { KeptRooms } from './host/keptRooms.js';
import { fileLeaveStore } from './host/leaveFiles.js';
import { fileLedgerStore, GitCredit } from './git/gitCredit.js';
import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import { DocumentBindings } from './binding/documentBindings.js';
import { OUTPUT_CHANNEL_NAME } from './constants.js';
import { COEDIT_SCHEME, CoEditFileSystemProvider } from './fs/coeditFileSystemProvider.js';
import { loadDeviceKeys } from './identity/deviceKeys.js';
import { GitHubLink } from './identity/githubLink.js';
import { ProfileStore } from './identity/profile.js';
import { vscodeSsoPrompt } from './identity/ssoPrompt.js';
import { SsoSignIn } from './identity/ssoSignIn.js';
import { ProblemReporter } from './log/problemReporter.js';
import { ReviewBaseProvider, reviewHostChanges } from './review/reviewFlow.js';
import { postPullReview, type PullReviewDependencies } from './review/pullReviewFlow.js';
import { exportComments } from './comments/exportFlow.js';
import { SessionSummaries } from './summary/summaryFlow.js';
import { RedactingLog } from './log/redactingLog.js';
import { nodeFetch, RelaySessions } from './net/relaySessions.js';
import { connectWebSocket } from './net/webSocketConnector.js';
import { SessionManager } from './session/sessionManager.js';
import { NotificationApprovals } from './ui/approvals.js';
import { registerCommands } from './ui/commands.js';
import { offerKeptRoom } from './ui/keptRoomFlow.js';
import { MergePreviews } from './ui/returnReview.js';
import { inviteFromUri, joinWithInvite, revealSharedFiles } from './ui/joinFlow.js';
import { registerSidebar, type Sidebar } from './ui/sidebar.js';
import { followSessions } from './run/runTerminals.js';
import { SharedUndo } from './undo/sharedUndo.js';
import { join } from 'node:path';
import { CommentsView } from './comments/commentsView.js';
import { LocksView } from './locks/locksView.js';
import { SuggestionsView } from './suggestions/suggestionsView.js';
import { SharedTerminals } from './terminal/terminalView.js';
import { SharedDebugging } from './debug/debugView.js';
import { SharedAi } from './ai/aiView.js';
import { SharedClassroom } from './classroom/classroomView.js';
import { COPY_SCHEME, CopyFileSystem } from './classroom/copyFiles.js';
import { SharedTests } from './tests/testsView.js';
import { ProviderKeys } from './ai/providerModels.js';
import { nodeProviderFetch } from './ai/providers.js';
import { HistoryPanels } from './history/historyPanel.js';
import { FileBadges } from './presence/fileBadges.js';
import { PortNotices } from './ui/portFlow.js';
import { fileHistoryStore, type HistoryStore } from './history/historyStore.js';
import { deleteHistory, openHistory, RecordingStatus, toggleRecording } from './ui/historyFlow.js';
import { COMMAND_IDS } from './ui/commandIds.js';
import { FollowStatus } from './ui/followFlow.js';
import { SessionStatusBar } from './ui/statusBar.js';
import type { ApprovalPrompt } from './session/session.js';

export interface CoEditApi {
  readonly sessions: SessionManager;
  readonly statusBar: SessionStatusBar;
  readonly followStatus: FollowStatus;
  readonly sidebar: Sidebar;
  readonly comments: CommentsView;
  readonly locks: LocksView;
  readonly suggestions: SuggestionsView;
  readonly terminals: SharedTerminals;
  readonly debugging: SharedDebugging;
  readonly ai: SharedAi;
  readonly classroom: SharedClassroom;
  readonly tests: SharedTests;
  readonly recordingStatus: RecordingStatus;
  readonly fileBadges: FileBadges;
  readonly historyPanels: HistoryPanels;
  readonly historyStore: HistoryStore;
  readonly reviews: ReviewBaseProvider;
  readonly profiles: ProfileStore;
  readonly log: RedactingLog;
  readonly credit: GitCredit;
  readonly undo: SharedUndo;
  readonly activationMs: number;
  setApprovals(prompt: ApprovalPrompt | null): void;
  setPullReviews(dependencies: PullReviewDependencies | null): void;
}

function clientVersionOf(context: vscode.ExtensionContext): string {
  const manifest = context.extension.packageJSON as { version?: unknown };
  return typeof manifest.version === 'string' ? manifest.version : '0.0.0';
}

let activeSessions: SessionManager | null = null;

export async function deactivate(): Promise<void> {
  const sessions = activeSessions;
  activeSessions = null;
  await sessions?.shutdown();
}

export async function activate(context: vscode.ExtensionContext): Promise<CoEditApi> {
  const activationStarted = performance.now();
  await initCrypto();
  const channel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
  const log = new RedactingLog(channel);
  const problems = new ProblemReporter(log, clientVersionOf(context));
  const reviewBases = new ReviewBaseProvider();
  const defaultPullReviews: PullReviewDependencies = { fetch: nodeFetch };
  let pullReviews = defaultPullReviews;
  const fileSystem = new CoEditFileSystemProvider();
  const bindings = new DocumentBindings(log);
  const profiles = new ProfileStore(context.globalState);
  const github = new GitHubLink(context.globalState);
  const sso = new SsoSignIn(context.secrets, vscodeSsoPrompt);
  const credit = new GitCredit({
    store: fileLedgerStore(context.globalStorageUri),
    fetch: nodeFetch,
    log,
  });
  const previews = new MergePreviews();
  const notifications = new NotificationApprovals(previews);
  let approvals: ApprovalPrompt = notifications;
  const historyStore = fileHistoryStore(join(context.globalStorageUri.fsPath, 'history'));
  const sessions = new SessionManager({
    clientVersion: clientVersionOf(context),
    connect: connectWebSocket,
    bindings,
    fileSystem,
    relays: new RelaySessions(() => loadDeviceKeys(context.secrets), nodeFetch, Date.now, {
      github: (scopes, required) => github.token(scopes, required),
      sso: (request) => sso.token(request),
      forgetSso: (serverUrl) => sso.forget(serverUrl),
    }),
    profile: () => profiles.ensure(),
    secrets: context.secrets,
    pendingStore: filePendingStore(context.globalStorageUri),
    leaveStore: fileLeaveStore(context.globalStorageUri),
    keptRooms: new KeptRooms(context.secrets, context.globalState),
    historyStore,
    authorship: credit,
    approvals: {
      ask: (request, context) => approvals.ask(request, context),
      cancel: (userId) => {
        approvals.cancel(userId);
      },
      confirmRuleChange: (path) => approvals.confirmRuleChange(path),
      reviewReturn: (review) => approvals.reviewReturn(review),
      confirmRun: (request) => approvals.confirmRun(request),
      confirmHistoryShare: (name) => approvals.confirmHistoryShare(name),
      confirmChangesShare: (name) => approvals.confirmChangesShare(name),
    },
    log,
  });
  activeSessions = sessions;
  const statusBar = new SessionStatusBar(sessions);
  const followStatus = new FollowStatus(sessions);
  const sidebar = registerSidebar(sessions);
  const recordingStatus = new RecordingStatus(sessions);
  const fileBadges = new FileBadges(sessions);
  const portNotices = new PortNotices(sessions);
  const historyPanels = new HistoryPanels();
  const summaries = new SessionSummaries(sessions);
  const comments = new CommentsView(sessions);
  const undo = new SharedUndo(bindings);
  const locks = new LocksView(sessions, bindings, (error) => {
    void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
  });
  const suggestions = new SuggestionsView(sessions, (error) => {
    void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
  });
  const terminals = new SharedTerminals(sessions, (error) => {
    void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
  });
  const debugging = new SharedDebugging(sessions, (error) => {
    void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
  });
  const ai = new SharedAi(
    sessions,
    (error) => {
      void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
    },
    new ProviderKeys(context.secrets),
    nodeProviderFetch,
  );
  const copyFiles = new CopyFileSystem(bindings);
  const tests = new SharedTests(sessions);
  const classroom = new SharedClassroom(sessions, copyFiles, context.globalStorageUri, (error) => {
    void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
  });
  context.subscriptions.push(
    channel,
    credit,
    previews,
    vscode.workspace.registerFileSystemProvider(COEDIT_SCHEME, fileSystem, {
      isCaseSensitive: true,
    }),
    vscode.workspace.registerFileSystemProvider(COPY_SCHEME, copyFiles, { isCaseSensitive: true }),
    copyFiles,
    tests,
    bindings,
    sessions,
    statusBar,
    followStatus,
    recordingStatus,
    fileBadges,
    portNotices,
    historyPanels,
    summaries,
    comments,
    locks,
    suggestions,
    terminals,
    debugging,
    ai,
    classroom,
    undo,
    vscode.commands.registerCommand(COMMAND_IDS.openHistory, async () => {
      await openHistory(sessions, historyStore, historyPanels).catch((error: unknown) => {
        void vscode.window.showErrorMessage(
          log.clean(error instanceof Error ? error.message : String(error)),
        );
      });
    }),
    reviewBases,
    vscode.commands.registerCommand(COMMAND_IDS.reviewHostChanges, async () => {
      await reviewHostChanges(sessions, reviewBases).catch((error: unknown) => {
        void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
      });
    }),
    vscode.commands.registerCommand(COMMAND_IDS.exportComments, async () => {
      await exportComments(sessions).catch((error: unknown) => {
        void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
      });
    }),
    vscode.commands.registerCommand(COMMAND_IDS.sessionSummary, async () => {
      await summaries.create().catch((error: unknown) => {
        void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
      });
    }),
    vscode.commands.registerCommand(COMMAND_IDS.postReview, async () => {
      await postPullReview(sessions, pullReviews).catch((error: unknown) => {
        void problems.showError(log.clean(error instanceof Error ? error.message : String(error)));
      });
    }),
    vscode.commands.registerCommand(COMMAND_IDS.toggleRecording, () => {
      toggleRecording(sessions);
    }),
    vscode.commands.registerCommand(COMMAND_IDS.deleteHistory, async () => {
      await deleteHistory(sessions, historyStore).catch((error: unknown) => {
        void vscode.window.showErrorMessage(
          log.clean(error instanceof Error ? error.message : String(error)),
        );
      });
    }),
    followSessions(sessions.onDidChange),
    ...sidebar.disposables,
    problems,
    ...registerCommands(sessions, profiles, github, log, credit, problems),
    vscode.window.registerUriHandler({
      handleUri: async (uri) => {
        const invite = inviteFromUri(uri);
        if (invite === null) {
          void vscode.window.showErrorMessage('This CoEdit link is not valid.');
          return;
        }
        await joinWithInvite(sessions, invite, log);
      },
    }),
  );
  void sessions.restore().then(
    async (session) => {
      if (session !== null) {
        await revealSharedFiles(session);
        return;
      }
      await offerKeptRoom(sessions).catch((error: unknown) => {
        const message = log.clean(error instanceof Error ? error.message : String(error));
        log.warn(`Could not resume the kept room: ${message}`);
        void vscode.window.showErrorMessage(`CoEdit could not resume the kept room: ${message}`);
      });
    },
    (error: unknown) => {
      const message = log.clean(error instanceof Error ? error.message : String(error));
      log.warn(`Could not rejoin after a reload: ${message}`);
      void vscode.window.showWarningMessage(
        `CoEdit could not rejoin the session after the reload: ${message}`,
      );
    },
  );
  void credit.start().catch((error: unknown) => {
    log.warn(
      `Git credit is unavailable: ${log.clean(error instanceof Error ? error.message : String(error))}`,
    );
  });
  const activationMs = Math.round(performance.now() - activationStarted);
  log.info(`CoEdit activated in ${String(activationMs)} ms`);
  return {
    activationMs,
    sessions,
    statusBar,
    followStatus,
    sidebar,
    recordingStatus,
    fileBadges,
    historyPanels,
    historyStore,
    reviews: reviewBases,
    comments,
    locks,
    suggestions,
    terminals,
    debugging,
    ai,
    classroom,
    tests,
    profiles,
    log,
    credit,
    undo,
    setApprovals: (prompt) => {
      approvals = prompt ?? notifications;
    },
    setPullReviews: (dependencies) => {
      pullReviews = dependencies ?? defaultPullReviews;
    },
  };
}
