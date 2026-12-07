import type { ConnectRelaySocket, Emitter, JoinRequest, RelayApi } from '@coedit/core';
import type { GuestRole, Role } from '@coedit/protocol';
import type * as vscode from 'vscode';
import type { DocumentBindings } from '../binding/documentBindings.js';
import type { SecretStore } from '../identity/deviceKeys.js';
import type { SessionPresence } from '../presence/sessionPresence.js';

export type SessionRole = 'host' | 'guest';

export type SessionEndReason =
  'ended_by_user' | 'host_left' | 'connection_lost' | 'removed' | 'room_ended';

export interface SessionEnd {
  readonly reason: SessionEndReason;
}

export interface Session {
  readonly role: SessionRole;
  readonly roomId: string;
  readonly onEnded: Emitter<SessionEnd>;
  readonly presence: SessionPresence;
  roleOf(userId: string): Role | null;
  end(): void;
}

export interface JoinDecision {
  readonly accept: boolean;
  readonly role: GuestRole;
}

export interface ApprovalPrompt {
  ask(request: JoinRequest): Promise<JoinDecision | null>;
  cancel(userId: string): void;
}

export interface SessionEnvironment {
  readonly serverUrl: string;
  readonly relayUrl: string;
  readonly userId: string;
  readonly token: string;
  readonly displayName: string;
  readonly api: RelayApi;
  readonly clientVersion: string;
  readonly connect: ConnectRelaySocket;
  readonly bindings: DocumentBindings;
  readonly secrets: SecretStore;
  readonly approvals: ApprovalPrompt;
  readonly log: vscode.LogOutputChannel;
}
