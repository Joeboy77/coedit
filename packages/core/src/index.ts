export {
  DEFAULT_BATCH_DELAY_MS,
  DocRegistry,
  type AppliedUpdate,
  type DocRegistryOptions,
  type SyncMessageType,
  type SyncTransport,
} from './docRegistry.js';
export {
  AttributionLedger,
  MAX_KNOWN_CLIENTS,
  UpdateAuthors,
  type AuthoredMessageType,
  type Contributor,
} from './credit/attribution.js';
export {
  applyCoAuthors,
  GITHUB_API_URL,
  lookupGitHubUser,
  noreplyEmail,
  resolveCreditEmail,
  trailerFor,
  type CoAuthor,
  type GitHubUser,
  type TrailerResult,
  type TrailerState,
} from './credit/coAuthors.js';
export {
  creditEmailSchema,
  creditSchema,
  isCreditEmail,
  MAX_CREDIT_EMAIL_LENGTH,
  readCredits,
  writeCredit,
  type Credit,
} from './credit/credits.js';
export { Emitter, type Listener, type Unsubscribe } from './emitter.js';
export {
  COMPLETED_MILESTONE,
  featureMilestones,
  isFeatureEnabled,
  type Feature,
  type FeatureContext,
} from './features.js';
export {
  decodeFilePayload,
  encodeFilePayload,
  FILE_ERRORS,
  HISTORY_CHUNK_BYTES,
  PORT_CHUNK_BYTES,
  PORT_CLOSE_REASONS,
  type PortCloseReason,
  HISTORY_ERRORS,
  MAX_SHARED_HISTORY_BYTES,
  type HistoryError,
  filePayloadSchemas,
  fromBase64,
  isFileMessageType,
  MAX_BLOB_BYTES,
  MAX_RUN_CHUNK_LENGTH,
  RUN_STATES,
  type RunState,
  toBase64,
  type FileError,
  type FileMessageType,
  type FilePayload,
  type FsOperation,
} from './files/fileMessages.js';
export {
  ALWAYS_HIDDEN_PATTERNS,
  DEFAULT_PROTECTED_PATTERNS,
  ProtectionRules,
  type GitIgnoreFile,
  type ProtectionSources,
  type Visibility,
} from './files/protection.js';
export { isWithin, MAX_PATH_LENGTH, normaliseSharedPath, parentOf } from './files/sharedPath.js';
export { LOCAL_ORIGIN, REMOTE_ORIGIN } from './origins.js';
export { UNDO_CAPTURE_MS, UserUndo } from './undo/userUndo.js';
export {
  readRunCommands,
  readRunners,
  RUN_SOURCES,
  runCommandSchema,
  writeRunCommands,
  writeRunners,
  type RunCommand,
  type RunSource,
} from './run/runRoom.js';
export {
  MASK,
  maskFor,
  MAX_HELD_LENGTH,
  MAX_PATTERNS,
  MAX_SECRET_LENGTH,
  MAX_SECRETS,
  readSecrets,
  SecretMasker,
  StreamRedactor,
  type Secret,
} from './run/secretMasker.js';
export {
  applyCommentOperation,
  COMMENT_ERRORS,
  commentOperationSchema,
  commentSchema,
  commentThreadSchema,
  MAX_COMMENT_LENGTH,
  MAX_COMMENT_THREADS,
  MAX_COMMENTS_PER_THREAD,
  readCommentThreads,
  writeCommentThreads,
  type Comment,
  type CommentActor,
  type CommentClock,
  type CommentError,
  type CommentOperation,
  type CommentOutcome,
  type CommentThread,
} from './comments/commentRoom.js';
export {
  COMMENT_TIMEOUT_MS,
  GuestComments,
  HostComments,
  type CommentClient,
  type CommentOptions,
  type CommentService,
} from './comments/commentService.js';
export {
  decodeHistory,
  encodeHistoryRecord,
  MAX_HISTORY_LINE_LENGTH,
  type HistoryRecord,
} from './history/historyLog.js';
export {
  HISTORY_TEXT_NAME,
  HistoryReplay,
  type AuthorRun,
  type Contribution,
  type HistoryFile,
  type HistoryFrame,
  type HistoryStep,
} from './history/historyReplay.js';
export {
  CHANGE_STATUSES,
  CHANGES_CHUNK_BYTES,
  CHANGES_ERRORS,
  decodeReviewChanges,
  encodeReviewChanges,
  MAX_CHANGED_FILES,
  MAX_SHARED_CHANGES_BYTES,
  reviewChangesSchema,
  SKIPPED_REASONS,
  type ChangedFile,
  type ChangesError,
  type ChangeStatus,
  type ReviewChanges,
  type SkippedReason,
} from './review/reviewChanges.js';
export {
  MAX_SHARED_PORTS,
  portNumberSchema,
  readSharedPorts,
  sharedPortSchema,
  writeSharedPorts,
  type SharedPort,
} from './ports/portRoom.js';
export { assignColors, PARTICIPANT_COLORS, preferredColorIndex } from './presence/colors.js';
export {
  Presence,
  PRESENCE_THROTTLE_MS,
  type Participant,
  type PresenceOptions,
  type PresenceTransport,
} from './presence/presence.js';
export {
  MAX_SELECTIONS,
  presenceStateSchema,
  relativePositionSchema,
  type PresenceRange,
  type PresenceState,
  type RelativePositionJson,
} from './presence/presenceState.js';
export { toAbsoluteIndex, toRelativePosition } from './presence/positions.js';
export type { ConnectRelaySocket, RelaySocket, RelaySocketHandlers } from './relaySocket.js';
export {
  ABNORMAL_CLOSURE,
  PING_INTERVAL_MS,
  RECONNECT_INITIAL_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  reconnectDelay,
  RoomClient,
  RoomClientError,
  shouldReconnect,
  WELCOME_TIMEOUT_MS,
  type CloseInfo,
  type ConnectionState,
  type ReconnectOptions,
  type JoinRequest,
  type ReceivedMessage,
  type RoleChange,
  type RoomClientOptions,
  type StoredPayload,
} from './roomClient.js';
export {
  readManifest,
  readRoomMeta,
  ROOM_MAPS,
  writeManifestEntry,
  writeRoomMeta,
  type ManifestEntry,
  type RoomMeta,
} from './roomDocument.js';
export {
  decodeDeviceKeyPair,
  httpBaseUrl,
  OPEN_RELAY_POLICY,
  RelayApi,
  RelayApiError,
  type CreatedRoom,
  type RelayCredentials,
  type HttpFetch,
  type HttpRequest,
  type HttpResponse,
  type RelayInvite,
  type RelaySession,
} from './relayApi.js';
export { timerScheduler, type Cancel, type Scheduler } from './scheduler.js';
export { MIN_SECRET_LENGTH, REDACTED, redact } from './redact.js';
export {
  applyStored,
  COMPACT_AFTER_UPDATES,
  COMPACT_INTERVAL_MS,
  Compactor,
  STORE_READ_TIMEOUT_MS,
  StoredDocs,
  StoreReadError,
  type CompactorOptions,
  type StoreClient,
  type StoredDocsOptions,
  type StoredState,
} from './storedDocs.js';
export {
  activeLocks,
  applyLockOperation,
  editTouches,
  keptLocks,
  LOCK_DURATIONS_MINUTES,
  LOCK_ERRORS,
  lockOperationSchema,
  lockSchema,
  MAX_LOCK_MINUTES,
  MAX_LOCKS,
  nextExpiry,
  rangesOverlap,
  readLocks,
  writeLocks,
  type EditSpan,
  type Lock,
  type LockActor,
  type LockClock,
  type LockError,
  type LockOperation,
  type LockOutcome,
  type LockResolver,
  type OffsetRange,
} from './locks/lockRoom.js';
export {
  MAX_TERMINAL_LINE,
  MAX_TERMINAL_WRITERS,
  mayType,
  readTerminal,
  TERMINAL_BACKLOG_CHARS,
  terminalLineSchema,
  terminalStateSchema,
  writeTerminal,
  type TerminalState,
} from './terminal/terminalRoom.js';
