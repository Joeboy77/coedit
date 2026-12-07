import type { ConnectRelaySocket, Emitter } from '@coedit/core';
import type * as vscode from 'vscode';
import type { DocumentBindings } from '../binding/documentBindings.js';

export type SessionRole = 'host' | 'guest';

export interface SessionEnd {
  readonly reason: 'ended_by_user' | 'host_left' | 'connection_lost';
}

export interface Session {
  readonly role: SessionRole;
  readonly roomId: string;
  readonly onEnded: Emitter<SessionEnd>;
  end(): void;
}

export interface SessionEnvironment {
  readonly relayUrl: string;
  readonly userId: string;
  readonly clientVersion: string;
  readonly connect: ConnectRelaySocket;
  readonly bindings: DocumentBindings;
  readonly log: vscode.LogOutputChannel;
}
