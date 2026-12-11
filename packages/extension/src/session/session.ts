import type * as vscode from 'vscode';
import type { ConnectRelaySocket, Contributor, Emitter, JoinRequest, RelayApi } from '@coedit/core';
import type { GuestRole, Role } from '@coedit/protocol';
import type { DocumentBindings } from '../binding/documentBindings.js';
import type { SecretStore } from '../identity/deviceKeys.js';
import type { RedactingLog } from '../log/redactingLog.js';
import type { SessionPresence } from '../presence/sessionPresence.js';
import type { SharedTexts } from '../files/sharedTexts.js';
import type { PendingStore } from '../guest/offlineEdits.js';
import type { CommentService } from '../comments/commentService.js';
import type { LockService } from '../locks/lockService.js';
import type { SuggestionService } from '../suggestions/suggestionService.js';
import type { TerminalService } from '../terminal/terminalService.js';
import type {
  AiService,
  DebugService,
  GuestClassroom,
  HostClassroom,
  RoomTestResults,
} from '@coedit/core';
import type { HistoryStore } from '../history/historyStore.js';
import type { KeptRooms } from '../host/keptRooms.js';
import type { LeaveStore } from '../host/leaveFiles.js';
import type { MergedFile, ReturnSummary } from '../host/returnMerge.js';
import type { RunAnswer, RunRequest } from '../run/hostRunner.js';
import type { RunService } from '../run/runService.js';
import type { ConnectionStatus } from './connectionStatus.js';

export type SessionRole = 'host' | 'guest';

export type SessionEndReason =
  | 'ended_by_user'
  | 'window_closed'
  | 'stepped_away'
  | 'host_left'
  | 'connection_lost'
  | 'removed'
  | 'room_ended';

export type StopReason = Extract<
  SessionEndReason,
  'ended_by_user' | 'window_closed' | 'stepped_away'
>;

export interface SessionEnd {
  readonly reason: SessionEndReason;
}

export interface SharedFileEntry {
  readonly path: string;
  readonly kind: 'text' | 'binary' | 'dir' | 'notebook';
  readonly protected: boolean;
}

export interface Session {
  readonly role: SessionRole;
  readonly roomId: string;
  readonly onEnded: Emitter<SessionEnd>;
  readonly presence: SessionPresence;
  readonly texts: SharedTexts;
  readonly status: ConnectionStatus;
  readonly runs: RunService;
  readonly comments: CommentService;
  readonly locks: LockService;
  readonly suggestions: SuggestionService;
  readonly terminal: TerminalService;
  readonly debug: DebugService;
  readonly ai: AiService;
  readonly classroom: HostClassroom | GuestClassroom;
  readonly tests: RoomTestResults;
  readonly recording: boolean;
  readonly onDidChangeRecording: Emitter<boolean>;
  readonly onDidChangeShared: Emitter<undefined>;
  readonly label: string;
  sharedEntries(): SharedFileEntry[];
  uriOfPath(path: string): vscode.Uri;
  loadHistory(): Promise<string>;
  roleOf(userId: string): Role | null;
  end(reason?: StopReason): void;
}

export interface JoinDecision {
  readonly accept: boolean;
  readonly role: GuestRole;
  readonly suggest?: boolean;
}

export interface JoinContext {
  readonly classroom: boolean;
}

export interface ApprovalPrompt {
  ask(request: JoinRequest, context?: JoinContext): Promise<JoinDecision | null>;
  cancel(userId: string): void;
  confirmRuleChange(path: string): Promise<boolean>;
  reviewReturn(review: ReturnReview): Promise<boolean>;
  confirmRun(request: RunRequest): Promise<RunAnswer | null>;
  confirmHistoryShare(name: string): Promise<boolean>;
  confirmChangesShare(name: string): Promise<boolean>;
}

export interface Authorship {
  record(file: vscode.Uri, people: readonly Contributor[]): Promise<void>;
}

export interface ReturnReview {
  readonly root: vscode.Uri;
  readonly summary: ReturnSummary;
  readonly people: readonly string[];
  readonly files: readonly MergedFile[];
}

export interface SessionEnvironment {
  readonly serverUrl: string;
  readonly relayUrl: string;
  readonly userId: string;
  readonly token: string;
  readonly displayName: string;
  readonly creditEmail: string | null;
  readonly authorship: Authorship;
  readonly api: RelayApi;
  readonly clientVersion: string;
  readonly connect: ConnectRelaySocket;
  readonly refreshToken: () => Promise<string>;
  readonly pendingStore: PendingStore;
  readonly leaveStore: LeaveStore;
  readonly keptRooms: KeptRooms;
  readonly historyStore: HistoryStore;
  readonly bindings: DocumentBindings;
  readonly secrets: SecretStore;
  readonly approvals: ApprovalPrompt;
  readonly log: RedactingLog;
}
