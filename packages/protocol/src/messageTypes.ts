export const CLIENT_CONTROL_TYPES = [
  'hello',
  'join-decision',
  'role-set',
  'remove',
  'store-read',
  'store-snapshot',
] as const;
export const SERVER_CONTROL_TYPES = [
  'welcome',
  'participant-joined',
  'participant-left',
  'join-pending',
  'join-request',
  'join-cancelled',
  'role-changed',
  'store-doc',
  'goodbye',
] as const;
export const ENCRYPTED_TYPES = [
  'sync-step1',
  'sync-step2',
  'doc-update',
  'awareness',
  'doc-open',
  'blob-read',
  'blob-data',
  'save',
  'fs-op',
  'fs-result',
  'run-start',
  'run-stop',
  'run-output',
  'run-state',
  'follow-me',
  'comment-op',
  'comment-result',
  'lock-op',
  'lock-result',
  'suggest-op',
  'suggest-result',
  'debug-op',
  'debug-result',
  'debug-output',
  'ai-ask',
  'ai-file',
  'hand',
  'copy-sync',
  'copy-update',
  'cell-run',
  'ai-result',
  'terminal-input',
  'terminal-output',
  'history-request',
  'history-data',
  'changes-request',
  'changes-data',
  'port-open',
  'port-data',
  'port-close',
] as const;
export const WRITE_TYPES = ['sync-step2', 'doc-update', 'save', 'fs-op'] as const;
export const STORED_TYPES = ['sync-step2', 'doc-update'] as const;
export const DIRECTED_TYPES = ['hand', 'copy-sync', 'copy-update'] as const;
export const MEMBER_CONTROL_TYPES = ['store-read', 'store-snapshot'] as const;

export type ClientControlType = (typeof CLIENT_CONTROL_TYPES)[number];
export type ServerControlType = (typeof SERVER_CONTROL_TYPES)[number];
export type ControlType = ClientControlType | ServerControlType;
export type EncryptedType = (typeof ENCRYPTED_TYPES)[number];
export type MessageType = ControlType | EncryptedType;

export const MESSAGE_TYPES: readonly MessageType[] = [
  ...CLIENT_CONTROL_TYPES,
  ...SERVER_CONTROL_TYPES,
  ...ENCRYPTED_TYPES,
];

export function isEncryptedType(type: MessageType): type is EncryptedType {
  return (ENCRYPTED_TYPES as readonly MessageType[]).includes(type);
}

export function isServerControlType(type: MessageType): type is ServerControlType {
  return (SERVER_CONTROL_TYPES as readonly MessageType[]).includes(type);
}

export function isClientControlType(type: MessageType): type is ClientControlType {
  return (CLIENT_CONTROL_TYPES as readonly MessageType[]).includes(type);
}

export function isStoredType(type: MessageType): boolean {
  return (STORED_TYPES as readonly MessageType[]).includes(type);
}

export function isMemberControlType(type: MessageType): boolean {
  return (MEMBER_CONTROL_TYPES as readonly MessageType[]).includes(type);
}

export function isDirectedType(type: MessageType): boolean {
  return (DIRECTED_TYPES as readonly MessageType[]).includes(type);
}

export function isWriteType(type: MessageType): boolean {
  return (WRITE_TYPES as readonly MessageType[]).includes(type);
}
