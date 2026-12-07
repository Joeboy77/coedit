# CoEdit

Build Specification for Claude Code — technical design, architecture and implementation plan

**Working name:** CoEdit (placeholder; rename everywhere once the final name is chosen)

**Document status:** Draft v0.1

**Date:** December 2026

**Product owner:** Joseph Acheampong

**Companion document:** CoEdit — Executive Summary and PRD (requirement IDs such as SY-2 or SC-4 refer to it)

## 0. Instructions for Claude Code

**Read this whole document before writing any code.** It is the technical source of truth for CoEdit. The PRD defines product behaviour; this document defines how to build it. If they conflict on behaviour, follow the PRD and flag the conflict. If they conflict on implementation, follow this document.

- **Build in milestone order (section 13).** Finish each milestone, with its tests passing and its acceptance criteria met, before starting the next. Do not build later-milestone features early.
- **Respect the locked decisions (section 2).** Do not change them without asking the product owner first. Record every other significant design choice in `DECISIONS.md` (date, decision, reason, alternatives considered).
- **Security rules in section 11 are absolute.** In particular: no byte of a protected file may ever leave the host process, and only the host may perform Git operations.
- **Test as you go.** Every milestone lists required tests. Convergence and protected-file tests must never be skipped or weakened to make them pass.
- **Ask before** adding a native (compiled) Node module, adding telemetry, adding a new network endpoint, or changing the wire protocol after M3.
- **Keep the editor-agnostic core separate from VS Code code** (section 4), so a browser client can reuse it later.
- **When something in this spec turns out to be wrong or impossible**, stop, explain the problem and propose an alternative rather than silently working around it.

## 1. What we are building

CoEdit is a VS Code extension, plus a small relay server, that gives Google Docs-style real-time co-editing of code. A **host** shares a file, a set of files, a folder or the whole workspace. CoEdit produces an **invite link**. A **guest** opens the link in VS Code, the host approves them, and from then on all participants edit the same files simultaneously. Changes sync automatically. Every participant has a name, avatar and colour; their cursors, selections and current file are visible to everyone.

Product rules that shape the architecture:

- **Host authority.** The host’s machine owns the real files on disk, Git, and all code execution. Guests work through a virtual file system.
- **Hybrid persistence.** By default a room exists only while the host is connected (with a short grace period). Optionally the host turns on **keep-alive**: encrypted room state is stored on the server so guests can continue while the host is offline; the host reviews and applies those changes to disk on return.
- **Hidden-but-usable secrets.** Protected files (`.env`, keys and so on) never leave the host machine. Because code runs on the host, the app still works for everyone. Secret values are masked in shared output.
- **Host-only Git with credit.** Only the host commits and pushes. CoEdit tracks who changed what and adds `Co-authored-by` trailers to the host’s commit message.
- **End-to-end encryption.** The relay server routes and (for keep-alive rooms) stores encrypted data it cannot read.
- **Production use.** No education or classroom features.

## 2. Locked decisions

| **Area** | **Decision** | **Reason** |
|---|---|---|
| Language | TypeScript (strict mode) everywhere: extension, core, server. | One language; shared types for the protocol. |
| Sync engine | Yjs (`yjs`) with `y-protocols` (sync and awareness). One `Y.Doc` per shared file plus one room document. | Mature CRDT; handles concurrent edits, offline merges and history. Never write a custom sync algorithm. |
| Authority | Host-authoritative for disk, Git and execution. Guests never touch the host’s disk directly. | Security and simplicity; matches the product model. |
| Transport | WebSocket (`wss://`, port 443) through a relay server. No peer-to-peer in v1. | Works through NAT and firewalls; simple to operate. P2P can be added later. |
| Encryption | `libsodium-wrappers` (WebAssembly, no native build): XChaCha20-Poly1305 secretbox with a 32-byte room key and a random nonce per message. | Works in the extension host and browser; strong, simple primitive. |
| Key distribution | The room key is in the invite link’s URL fragment (`#k=…`) and is never sent to any server. | Browsers and the URI handler never transmit fragments to servers. |
| Identity | GitHub sign-in via `vscode.authentication.getSession("github", …)`; optional anonymous guests with a display name. | Built into VS Code; gives name, avatar and noreply email. |
| Repository layout | pnpm workspaces monorepo (section 4). | Shared packages, one build. |
| Extension bundling | esbuild, single bundle per entry point. No native Node modules in the extension. | Native modules break across VS Code versions and platforms. |
| Server runtime | Node.js 20 LTS or later, `ws` library, SQLite (`better-sqlite3`) for keep-alive storage in v1, Docker image for deployment. | Small, self-hostable, easy to run. |
| Validation | All decoded network messages validated with `zod` schemas before use. | Network input is untrusted. |
| Distribution | VS Code Marketplace and Open VSX. | Reach VS Code and VS Code-based editors. |

## 3. Glossary

| **Term** | **Meaning in code** |
|---|---|
| Room | A session: `roomId`, host, participants, share scope, room key, settings. |
| Room doc | A `Y.Doc` holding room-wide shared state: file manifest, participants’ client IDs, comments, locks, run state. |
| File doc | A `Y.Doc` per shared text file, containing one `Y.Text` named `content`. |
| fileId | Stable UUID for a file, unchanged by renames. The manifest maps `fileId` to relative path. |
| Manifest | `Y.Map` in the room doc: `fileId → { path, kind, size, readOnly, protected }`. |
| Host session / guest session | The extension runs in one of two modes per room. |
| LOCAL_ORIGIN | Transaction origin marking edits typed by the local user. |
| REMOTE_ORIGIN | Transaction origin for updates received from the network. |
| Protected file | A host file matched by protection rules. Never read, sent, stored or logged outside the host. |
| Attribution ledger | Record of which user changed which file since the last commit. |

## 4. Architecture

### 4.1 Component overview

```
  HOST MACHINE                                      GUEST MACHINE(S)
 +-------------------------------+               +-------------------------------+
 | VS Code + CoEdit (host mode)  |               | VS Code + CoEdit (guest mode) |
 |  - DocumentBinding (file://)  |               |  - DocumentBinding (coedit://)|
 |  - ProtectionRules            |               |  - CoEditFileSystemProvider   |
 |  - RunService + Redactor      |               |  - Presence UI                |
 |  - Git co-author service      |               |  - Per-user undo              |
 |  - Disk writer / FS watcher   |               |  - Offline update cache       |
 |  - core: RoomClient, Y.Docs   |               |  - core: RoomClient, Y.Docs   |
 +---------------+---------------+               +---------------+---------------+
                 |  wss:// encrypted envelopes                    |
                 +-------------------+   +------------------------+
                                     |   |
                          +----------v---v-----------+
                          |  CoEdit relay server     |
                          |  - auth, rooms, roles    |
                          |  - routes ciphertext     |
                          |  - keep-alive store      |
                          |    (encrypted, SQLite)   |
                          +--------------------------+
```

The server sees routing metadata (room ID, message type, sender, size, timing) but never content. Protected files exist only on the host machine.

### 4.2 Repository layout

```
coedit/
  CLAUDE.md                 # short guide for Claude Code (see section 16)
  DECISIONS.md              # running log of design decisions
  docs/                     # this spec and the PRD (Markdown copies)
  package.json  pnpm-workspace.yaml  tsconfig.base.json
  packages/
    protocol/               # message types, zod schemas, binary encoding, crypto
    core/                   # editor-agnostic: RoomClient, doc registry, awareness,
                            #   attribution, history log, redactor, path rules
    extension/              # VS Code extension
      src/extension.ts
      src/session/          # hostSession.ts, guestSession.ts, sessionManager.ts
      src/binding/          # documentBinding.ts, positions.ts, applyQueue.ts
      src/fs/               # coeditFileSystemProvider.ts
      src/protect/          # protectionRules.ts (uses core path rules)
      src/presence/         # cursorDecorations.ts, participantsView.ts, fileBadges.ts
      src/undo/             # undoService.ts
      src/run/              # runService.ts, runTerminal.ts, portShare.ts
      src/git/              # coAuthors.ts
      src/history/          # historyPanel.ts (webview)
      src/comments/         # commentsController.ts
      src/ui/               # statusBar.ts, sidebar.ts, joinFlow.ts, commands.ts
    server/                 # relay server and keep-alive store
    test-utils/             # headless fake clients, fuzz harness, fixtures
```

### 4.3 Package responsibilities

| **Package** | **Responsibilities** | **Must not** |
|---|---|---|
| protocol | Message type definitions, zod schemas, envelope encode/decode, encryption helpers, protocol version constant. | Depend on VS Code or Node-only APIs. |
| core | RoomClient (connect, reconnect, send, receive), DocRegistry (room doc and file docs), awareness, attribution ledger, history log, redactor, gitignore-style matching. | Import `vscode`. Must run in Node and the browser. |
| extension | All VS Code integration: commands, bindings, file system provider, UI, host services (disk, run, Git). | Contain sync logic that belongs in core. |
| server | Authentication, room lifecycle, role enforcement on metadata, message routing, keep-alive storage, rate limits. | Decrypt, parse or log message bodies. |

## 5. Data model

### 5.1 Room document (Y.Doc, guid = roomId)

```
roomDoc.getMap("meta")       // { protocolVersion, hostUserId, createdAt, keepAlive: boolean,
                             //   scopeKind: "file"|"files"|"folder"|"workspace" }
roomDoc.getMap("manifest")   // fileId -> { path: string, kind: "text"|"binary"|"dir",
                             //   size: number, readOnly: boolean, protected: boolean }
roomDoc.getMap("users")      // userId -> { name, avatarUrl, email?, color, role }
                             //   role: "host"|"editor"|"viewer"; canRun: boolean
roomDoc.getMap("clients")    // Yjs clientID (string) -> userId   (for attribution)
roomDoc.getArray("comments") // CommentThread objects (section 8.11)
roomDoc.getMap("locks")      // lockId -> { userId, fileId, start, end, expiresAt } (P2)
roomDoc.getMap("run")        // commandId -> { label, command, cwd, state, startedBy }
```

- Only the host writes `meta`, `manifest`, `users` (role fields) and `run` definitions. Guests’ attempts to change these are ignored and reverted by the host (validate in an observer).
- Protected files appear in the manifest only as `{ path, protected: true }` with no size or content, and only if the host setting `coedit.showProtectedPlaceholders` is true.
- Use Yjs `Y.PermanentUserData` or the `clients` map to tie every Yjs `clientID` to a `userId`. Each Y.Doc instance gets a new clientID per session, so register it on connect.

### 5.2 File document (Y.Doc, guid = fileId)

```
fileDoc.getText("content")   // the full text of the file
```

- File docs are created lazily: the host creates one when the file is first opened by anyone or first changed.
- Binary files and files larger than `coedit.maxSyncedFileSizeMB` (default 2) are not represented as Y.Text; guests read them on request as read-only bytes (section 7).
- Text is stored exactly as on disk, including CRLF line endings, so offsets match VS Code documents (section 8.1).

### 5.3 Awareness state (per client, y-protocols awareness)

```
{
  user:   { id, name, avatarUrl, color },
  fileId: string | null,                       // active file
  selections: [{ anchor: RelPos, head: RelPos }], // Y.RelativePosition JSON
  visible: { start: RelPos, end: RelPos } | null, // visible range, for follow mode
  following: userId | null,
  typingAt: number | null,                     // timestamp of last edit, for name labels
  net: { rttMs: number } | null
}
```

Use `Y.createRelativePositionFromTypeIndex` and `Y.createAbsolutePositionFromRelativePosition` so cursors stay correct while text changes. Throttle awareness broadcasts to one every 80 ms (250 ms in low-data mode).

## 6. Server

### 6.1 Responsibilities

- Verify identity: accept a GitHub access token at connect, verify it once with the GitHub API, and issue a short-lived server session token. Anonymous guests get a guest identity with `anonymous: true`.
- Create rooms, hold room membership and roles, issue and revoke invite tokens.
- Route encrypted envelopes between participants of the same room.
- Enforce roles on metadata: drop `doc-update` envelopes from viewers; accept control messages (`role-set`, `remove`, `scope-*`) only from the host.
- For keep-alive rooms: store encrypted snapshots and update logs per document; serve them to authorised participants.
- Rate-limit (per connection messages per second and bytes per second), cap message size (default 1 MB) and participants per room (default 25).
- Never decrypt, inspect or log envelope bodies. Logs contain only IDs, types, sizes and errors.

### 6.2 HTTP and WebSocket API

| **Endpoint** | **Purpose** |
|---|---|
| POST /v1/auth | Exchange GitHub token (or anonymous display name) for a server session token. |
| POST /v1/rooms | Host creates a room. Returns `roomId`, `hostToken`, `inviteToken`. |
| POST /v1/rooms/:id/invites | Host creates a new invite token with expiry; returns it. |
| DELETE /v1/rooms/:id/invites/:token | Host revokes an invite token. |
| PATCH /v1/rooms/:id | Host updates settings: keep-alive on/off, approval required, anonymous allowed. |
| DELETE /v1/rooms/:id | Host ends the room and deletes all stored data. |
| GET /v1/health | Health check. |
| WS /v1/ws | Single WebSocket per client. First frame must be `hello` with session token and room credentials. |

### 6.3 Keep-alive storage

- Tables: `rooms`, `members`, `invites`, `doc_snapshots (room_id, doc_id, seq, ciphertext)`, `doc_updates (room_id, doc_id, seq, ciphertext, sender, ts)`.
- Clients periodically upload an encrypted snapshot (every 200 updates or 5 minutes); the server then deletes older updates for that doc.
- Rooms with no connection for `ROOM_RETENTION_DAYS` (default 30) are deleted.
- For rooms without keep-alive, the server stores nothing beyond membership while the room is live.

### 6.4 Configuration (environment variables)

```
PORT=8080
PUBLIC_URL=https://relay.example.com
DB_PATH=/data/coedit.sqlite
MAX_PARTICIPANTS=25
MAX_MESSAGE_BYTES=1048576
ROOM_RETENTION_DAYS=30
HOST_GRACE_SECONDS=300
ALLOW_ANONYMOUS=true
```

## 7. Wire protocol

### 7.1 Envelope

Every WebSocket frame is a binary envelope. The header is cleartext (the server needs it for routing and enforcement); the body is encrypted with the room key.

```
Envelope {
  v: 1,                    // protocol version
  type: MessageType,       // cleartext
  roomId: string,
  docId?: string,          // roomId for the room doc, fileId for file docs
  from: string,            // set by the server from the authenticated connection
  to?: string,             // optional single recipient (userId)
  seq: number,             // per-sender sequence number
  nonce: Uint8Array(24),
  body: Uint8Array         // secretbox(roomKey, nonce, encode(payload))
}
```

- Encode with `lib0` encoding (already a Yjs dependency). Compress payloads with deflate **before** encryption when larger than 512 bytes.
- Control messages that the server must act on (`hello`, `join-request`, `join-decision`, `role-set`, `remove`, `ping`) carry a cleartext body and no secret content.
- Clients must ignore any envelope whose `from` does not match a current participant, and must re-validate role rules locally (for example, ignore doc updates from viewers).

### 7.2 Message types

| **Type** | **Direction** | **Payload** |
|---|---|---|
| hello | client → server | session token, roomId, hostToken or inviteToken, client version |
| join-request | server → host | guest userId, name, avatarUrl, anonymous flag |
| join-decision | host → server → guest | accept/decline, role, canRun |
| participant-joined / -left | server → all | userId |
| role-set | host → server → all | userId, role, canRun |
| remove | host → server | userId (server disconnects and revokes) |
| sync-step1 | any → any | docId, Yjs state vector |
| sync-step2 | any → any | docId, Yjs update with what the requester is missing |
| doc-update | any → all | docId, Yjs update (batched every 30–50 ms) |
| awareness | any → all | awareness update (room doc only) |
| doc-open | guest → host | fileId; host creates or loads the file doc and starts sync |
| blob-read | guest → host | fileId; host replies with `blob-data` for binary or oversized files |
| save | any → host | fileId; host writes current content to disk |
| fs-op | editor → host | create / rename / delete with paths; host validates and applies |
| run-start / run-stop | runner → host | commandId |
| run-output | host → all | commandId, redacted output chunk, stream (stdout/stderr) |
| run-state | host → all | commandId, state, exit code |
| port-data | host ↔ guest | tunnelled TCP frames for port sharing (v1.0) |
| ping / pong | any ↔ server | timestamps for RTT and liveness |

## 8. Core algorithms and VS Code integration

### 8.1 Binding a VS Code document to Y.Text

This is the most important piece of code. One `DocumentBinding` exists per open shared document, on both host (`file:` URIs) and guests (`coedit:` URIs).

#### Local edits → Y.Text

```
workspace.onDidChangeTextDocument(e => {
  const b = bindings.get(e.document.uri); if (!b) return;
  if (b.applyingRemote) return;                // never echo our own remote applies
  if (!b.canEdit) { b.revertLocal(e); return; } // viewers: undo the change, show message
  const changes = [...e.contentChanges].sort((a, c) => c.rangeOffset - a.rangeOffset);
  b.ydoc.transact(() => {
    for (const ch of changes) {               // descending offsets: earlier ones stay valid
      if (ch.rangeLength > 0) b.ytext.delete(ch.rangeOffset, ch.rangeLength);
      if (ch.text.length > 0) b.ytext.insert(ch.rangeOffset, ch.text);
    }
  }, LOCAL_ORIGIN);
});
```

#### Y.Text → VS Code document

```
ytext.observe((event, tr) => {
  if (tr.origin === LOCAL_ORIGIN) return;
  b.queue.push(event.delta);                  // apply serially, never concurrently
  b.drain();
});
 
async function applyDelta(delta) {          // delta offsets -> ranges in the ORIGINAL text
  const edit = new WorkspaceEdit(); let orig = 0;
  for (const op of delta) {
    if (op.retain) orig += op.retain;
    else if (op.delete) {
      edit.delete(uri, range(orig, orig + op.delete)); orig += op.delete;
    }
    else if (op.insert) edit.insert(uri, doc.positionAt(orig), op.insert);
  }
  b.applyingRemote = true;
  try { await workspace.applyEdit(edit); } finally { b.applyingRemote = false; }
  if (doc.getText() !== ytext.toString()) b.resyncFromYText();  // drift guard
}
```

- **Offsets:** Yjs `Y.Text` indexes and VS Code document offsets both count UTF-16 code units (JavaScript string indices). Keep it that way; never mix in UTF-8 byte offsets. Test with emoji and accented and non-Latin characters.
- **Race conditions:** a local keystroke can land while `applyEdit` is pending. The drift guard compares full text after each apply; on mismatch, `resyncFromYText` replaces only the differing span (compute with `fast-diff`) and logs a warning with the document version. Count drift events in debug metrics; they should be rare.
- **Batching:** collect local Yjs updates for 30–50 ms and merge them with `Y.mergeUpdates` before sending.
- **Line endings:** the host’s file content is authoritative; guests receive the same characters, including `\r`. Do not normalise.
- **Read-only enforcement for viewers:** guest `coedit:` documents for viewers are served with `FilePermission.Readonly` by the file system provider, which makes VS Code block typing.

### 8.2 Guest file system (CoEditFileSystemProvider)

- Register `workspace.registerFileSystemProvider("coedit", provider, { isCaseSensitive: true })`. URIs look like `coedit://<roomId>/<relative/path>`.
- On join, add the room as a workspace folder with `workspace.updateWorkspaceFolders`. If this reloads the window, restore the session from `context.globalState` and the stored room key in `context.secrets`.
- `readDirectory` and `stat` come from the manifest. `readFile` returns the file doc’s text (sending `doc-open` first if needed) or `blob-data` for binary files.
- `writeFile` updates Y.Text through the binding (if not already equal) and sends `save` to the host.
- `createDirectory`, `rename`, `delete` send `fs-op` to the host and resolve when the manifest reflects the change.
- Protected placeholders: `stat` works, `readFile` throws `FileSystemError.NoPermissions("Protected by host")`.
- Fire `onDidChangeFile` from manifest observers so the explorer updates live.

### 8.3 Host services: disk, saves and external changes

- The host applies remote edits to its own `file:` documents through the same binding. VS Code loads unopened files in the background for `WorkspaceEdit`.
- **Saving:** on a `save` message, or when `coedit.autoSaveSharedFiles` is on (default true, 1.5 s after the last change), the host calls `document.save()`. Guests see the saved state in the status bar.
- **External changes on the host** (git checkout, pull, formatters, code generators): a `FileSystemWatcher` over the scope detects changes to files that are not dirty in the editor; read the new content, diff against `ytext.toString()` with `fast-diff`, and apply as a host-origin transaction. New and deleted files update the manifest.
- **fs-op validation:** the host rejects any path outside the scope, any path containing `..` after normalisation, any path matching protection rules, and any operation from a viewer.

### 8.4 Protection rules (secrets)

Implemented once in `core` (pure path matching with the `ignore` npm package) and enforced only in host code. Rule sources, in order:

- Built-in defaults: `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.pypirc`, `.netrc`, `.aws/**`, `.ssh/**`, `credentials.*`, `secrets.*`, `*.tfstate`, `serviceAccount*.json`.
- `.gitignore` files in scope, if `coedit.protectGitignored` is true (default).
- `.coeditignore` at the scope root (same syntax). Supports negation (`!`) to un-protect specific paths.
- `coedit.protectedPatterns` setting.

Enforcement points (each needs a test proving a protected file cannot pass through it): manifest building, `doc-open`, `blob-read`, `fs-op`, run output, history log, keep-alive upload, error messages and logs. Rules are evaluated on the host when the session starts and re-evaluated when the host’s own rule files change. Guest edits to `.gitignore` or `.coeditignore` take effect only after the host accepts a prompt.

**Honest limitation to surface in the UI:** a participant who can both edit and run code can write code that prints a secret. Masking (8.5) reduces accidents but is not a security boundary. That is why run permission is separate and off by default.

### 8.5 Run service and output masking

- Run definitions come from `package.json` scripts, `tasks.json`, `launch.json` (command only, no debugging), and `coedit.runCommands`. Only the host can add or edit definitions. Guests can only start a predefined command by `commandId`; they can never send arbitrary command strings.
- Execute on the host with `child_process.spawn` (shell true, cwd inside scope, host environment). The first `run-start` per guest per session requires host confirmation: Allow / Always this session / Deny.
- Show output to every participant in a `Pseudoterminal` (`window.createTerminal({ name, pty })`), read-only for guests in v1.
- **Redactor (core):** before any output leaves the host, replace every occurrence of known secret values with `••••[KEY_NAME]`. Secret values come from parsing protected dotenv files (`dotenv.parse`), the values of the host process environment variables they define, PEM blocks, and `coedit.redactPatterns` regexes. Ignore values shorter than 6 characters. Handle chunk boundaries by holding back the last (longest secret length − 1) characters of each stream until the next chunk or stream end.
- **Port sharing (v1.0):** host opts in per port; guests get a local TCP listener on the same port that tunnels through `port-data` messages. Encrypt like everything else. Warn about bandwidth.
- Interactive shared terminals are P2. Do not attempt `node-pty` or other native modules without approval.

### 8.6 Per-user undo

- VS Code does not expose its undo stack to extensions. Remote edits applied with `applyEdit` land on the local native undo stack, so native Ctrl+Z can undo other people’s work.
- Create one `Y.UndoManager(ytext, { trackedOrigins: new Set([LOCAL_ORIGIN]), captureTimeout: 500 })` per bound document.
- Maintain a context key `coedit.sharedEditorFocused` (true when the active editor is a bound document) with `commands.executeCommand("setContext", …)`.
- Contribute keybindings for `coedit.undo` and `coedit.redo` on Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z (Cmd on macOS) with `when: "editorTextFocus && coedit.sharedEditorFocused"`. They call `undoManager.undo()` / `redo()`. The resulting Yjs changes are broadcast like local edits and applied to the editor like remote edits (use a dedicated `UNDO_ORIGIN` and handle both paths).
- Setting `coedit.perUserUndo` (default true) lets users fall back to native undo.

### 8.7 Hybrid persistence and host reconciliation

- **Host-based (default):** on host disconnect the server notifies guests; guests switch bindings to read-only and show a banner. After `HOST_GRACE_SECONDS` without the host, the server closes the room.
- **Keep-alive:** when on, each participant uploads encrypted snapshots and updates (section 6.3). Guests stay editable while the host is offline. Only the host can approve joiners, so new joins wait until the host returns. Run commands are unavailable while the host is away, because they execute on the host machine.
- **Host return:** load stored state into fresh docs and merge (CRDT merge is automatic). Then reconcile with disk for each file: compare the disk content hash with `lastSyncedHash` saved in `context.storageUri` when the host left. If the disk is unchanged, the merged Y.Text is the result. If the disk changed too, apply the disk diff (relative to the last synced snapshot) into Y.Text as a host transaction, so both sides’ edits survive.
- Before writing anything to disk, show a summary panel (“37 changes in 5 files by Kofi and Ama”) with per-file diffs; write only after the host clicks Apply. Store the last synced snapshot and hashes in `context.storageUri`, never in the workspace.

### 8.8 Git attribution

- Attribution ledger (core): on every applied transaction, map the transaction’s clientIDs to userIds (via the `clients` map) and record `fileId → Set<userId>` since the last commit. Persist in `context.storageUri`.
- Use the built-in Git extension API: `extensions.getExtension("vscode.git").exports.getAPI(1)`.
- When the host’s staged changes include files with guest contributors, append trailers to `repository.inputBox.value`: a blank line then `Co-authored-by: Name <email>` per contributor, without duplicates. Provide the command “CoEdit: Commit with co-authors” and also update the input box automatically when staging changes (setting `coedit.autoCoAuthors`, default true).
- Email source, in order: the address the guest set in CoEdit settings, their public GitHub email, or `ID+login@users.noreply.github.com`. If none, skip that person and show a hint.
- When `repository.state.HEAD.commit` changes, clear ledger entries for files included in that commit.
- Guests never trigger Git operations. No Git messages exist in the protocol.

### 8.9 Presence UI

- **Colours:** deterministic from a hash of userId into a palette of 12 colours that keep contrast in light and dark themes.
- **Cursors and selections:** one `TextEditorDecorationType` per participant: selection background at 25% opacity, cursor as a 2 px left border, and a name label via `after.contentText` shown while `typingAt` is within the last 3 seconds.
- **Participants view:** a `TreeDataProvider` in the CoEdit sidebar with avatar (downloaded once, cached in `context.globalStorageUri`; fallback to an initials SVG), name, role, current file and connection quality. Context menu: Jump to, Follow, Change role, Grant run, Remove.
- **File badges:** `window.registerFileDecorationProvider` with up to two initials and a tooltip listing who has the file open.
- **Recent change tint (P1):** briefly tint inserted text in the author’s colour, fading after 3 seconds.
- **Status bar:** “CoEdit: 3” with a state icon (connected, reconnecting, offline, host away).

### 8.10 Follow mode

Following user X: when X’s awareness `fileId` or `visible` range changes, open that file and call `editor.revealRange(range, TextEditorRevealType.InCenterIfOutsideViewport)`. Stop following when the local user changes the active editor, scrolls or types. “Bring everyone here” sends a host message asking all clients to follow the host until they move.

### 8.11 Comments

Use `comments.createCommentController`. Store threads in `roomDoc.getArray("comments")` as `{ id, fileId, start: RelPos, end: RelPos, resolved, replies: [{ userId, body, ts }] }`. Render with `CommentThread` objects, converting relative positions to ranges whenever the text changes.

### 8.12 History replay and contribution stats

- History log (core): append every applied Yjs update with `{ ts, docId, userIds }` to an append-only file under `context.storageUri` on the host (and the encrypted keep-alive log when enabled). Never log protected files (they have no docs).
- History panel: a webview with a timeline slider. To render time T for a file, replay updates up to T into a fresh Y.Doc, and colour text by author using the clientID of each Yjs item (map via `clients`).
- Contribution summary per user: characters and lines inserted and deleted, files touched, active minutes (minutes with at least one edit).
- Recording indicator in the status bar while history is on. The host can disable it per room and delete history.

### 8.13 Invite links and join flow

```
https://<PUBLIC_URL>/j/<roomId>?i=<inviteToken>#k=<base64url roomKey>
        -> small landing page that redirects to:
vscode://<publisher>.coedit/join?s=<serverUrl>&r=<roomId>&i=<inviteToken>#k=<roomKey>
```

- Register `window.registerUriHandler`; read the key from `uri.fragment`. The landing page passes the fragment through client-side only; it must never log or send it.
- Store the room key in `context.secrets` (SecretStorage), never in settings or plain files.
- Join sequence: guest authenticates → `hello` with inviteToken → server sends `join-request` to host → host approves with role → server sends `join-decision` and adds membership → guest runs sync-step1 on the room doc → opens the host’s current file.
- If the host has approval off, the server admits guests with the room’s default role (still never anonymous without approval).

### 8.14 Reconnection, offline and low-data mode

- RoomClient reconnects with exponential backoff (0.5 s doubling to 30 s, with jitter). On reconnect, run sync-step1 for every open doc; Yjs state vectors make this send only missing data.
- While disconnected, local edits keep applying to Y.Docs; persist pending updates to `context.storageUri` so they survive a window reload.
- Low-data mode (`coedit.lowDataMode`): awareness every 250 ms, update batching 150 ms, no avatar downloads, compression always on.
- Send `ping` every 15 s; show RTT in the participants view.

## 9. Extension settings

| **Setting** | **Default** | **Purpose** |
|---|---|---|
| coedit.serverUrl | hosted relay URL | Relay server to use (self-hosters change this). |
| coedit.requireApproval | true | Host approves each joiner. |
| coedit.defaultRole | "editor" | Role offered by default when approving. |
| coedit.allowAnonymous | false | Allow guests without GitHub sign-in. |
| coedit.protectGitignored | true | Treat .gitignore matches as protected. |
| coedit.protectedPatterns | [] | Extra protected globs. |
| coedit.showProtectedPlaceholders | true | Show protected files to guests as locked names. |
| coedit.redactPatterns | [] | Extra regexes masked in shared output. |
| coedit.runCommands | [] | Extra runnable commands defined by the host. |
| coedit.autoSaveSharedFiles | true | Host writes shared files to disk after edits settle. |
| coedit.keepAliveDefault | false | New rooms start with keep-alive on or off. |
| coedit.perUserUndo | true | Ctrl+Z undoes only your own changes in shared files. |
| coedit.autoCoAuthors | true | Add Co-authored-by trailers automatically. |
| coedit.coAuthorEmail | "" | Email used when others credit you. |
| coedit.lowDataMode | false | Reduce bandwidth use. |
| coedit.recordHistory | true | Record session history for replay. |
| coedit.maxSyncedFileSizeMB | 2 | Larger files are shared read-only. |

## 10. Commands

| **Command ID** | **Title** |
|---|---|
| coedit.shareWorkspace | CoEdit: Share Workspace |
| coedit.shareResource | Share with CoEdit (explorer and editor context menus; file or folder) |
| coedit.shareSelection | CoEdit: Share Selected Files… |
| coedit.join | CoEdit: Join Session from Link… |
| coedit.copyInviteLink | CoEdit: Copy Invite Link |
| coedit.revokeInviteLink | CoEdit: Revoke Invite Link |
| coedit.endSession / coedit.leaveSession | CoEdit: End Session / Leave Session |
| coedit.manageParticipants | CoEdit: Manage Participants |
| coedit.follow / coedit.bringEveryoneHere | CoEdit: Follow Participant… / Bring Everyone Here |
| coedit.toggleKeepAlive | CoEdit: Keep This Room Alive (on/off) |
| coedit.run | CoEdit: Run Shared Command… |
| coedit.sharePort | CoEdit: Share Port… |
| coedit.commitWithCoAuthors | CoEdit: Commit with Co-authors |
| coedit.openHistory | CoEdit: Session History |
| coedit.undo / coedit.redo | Internal; bound to undo and redo keys in shared editors |

## 11. Security rules (absolute)

- No content of a protected file may leave the host process by any path: protocol messages, keep-alive uploads, history, run output (unmasked), logs, error messages, telemetry or crash reports.
- Only the host performs Git operations. The protocol contains no Git messages.
- Guests can execute only host-defined commands, only with run permission, and only after host confirmation.
- All file system operations requested by guests are validated on the host against scope and protection rules; paths are normalised and `..` traversal is rejected.
- The room key never reaches the server. It lives only in link fragments, memory and SecretStorage.
- All decoded messages are validated with zod; invalid messages are dropped and counted, never partially applied.
- Logs never contain file content, secrets, room keys or tokens. Use a single `OutputChannel("CoEdit")` with a redacting logger.
- No telemetry unless the user opts in, and never content.

### Threats and mitigations

| **Threat** | **Mitigation** |
|---|---|
| Server operator reads code | End-to-end encryption; key only in link fragment. |
| Leaked invite link | Host approval by default, expiry, revocation, participant removal. |
| Removed participant keeps the room key | Server refuses their connections and stored data. Key rotation on removal is P2 (documented limitation). |
| Guest reads secrets by path tricks | Host-side validation and protection checks at every enforcement point; tests per point. |
| Guest prints secrets via code | Separate run permission, host confirmation, masking, UI warning (limitation acknowledged). |
| Malicious or malformed messages | zod validation, size limits, rate limits, ignore non-participants. |
| Viewer forges edits | Server drops doc-updates from viewers; clients also ignore them; host reverts room-doc changes by non-hosts. |

## 12. Testing strategy

| **Kind** | **What** | **Tools** |
|---|---|---|
| Unit | Envelope encoding, crypto round-trips, zod schemas, protection matching, redactor (including secrets split across chunks), delta-to-WorkspaceEdit conversion, co-author trailer formatting. | Vitest |
| Convergence fuzzing | 3–5 headless clients apply random inserts and deletes (with emoji, CRLF and multi-byte text), random disconnects and reconnects; all must converge to identical text. Run thousands of seeds in CI. | Vitest + fast-check, test-utils fake clients |
| Binding tests | Simulated VS Code document with interleaved local and remote edits, multi-cursor edits and pending applyEdit; no drift, no echo. | Vitest with a fake document model |
| Must-never-leak suite | For every enforcement point in 8.4, attempt to obtain a protected file’s content as a guest; assert that no message, upload or log contains the secret marker string. | Vitest + server in-process |
| Extension integration | Activate, share a fixture workspace, join with a headless client, edit both ways, save, rename, delete. | @vscode/test-electron |
| Server | Auth, room lifecycle, role enforcement, rate limits, keep-alive storage and retention. | Vitest + supertest + ws |
| Performance | Typing latency with 10 active clients; 20,000-file manifest; bandwidth in low-data mode. | Benchmarks in test-utils |

## 13. Milestones

Each milestone ends with passing tests and a short demo note in `docs/milestones.md`. PRD requirement IDs are in brackets.

### M0 — Scaffold

**Tasks**

- pnpm monorepo, tsconfig, ESLint, Prettier, Vitest, esbuild, GitHub Actions CI.
- Empty extension that activates and shows the CoEdit sidebar; empty server with `/v1/health`; Dockerfile.
- CLAUDE.md, DECISIONS.md, docs/ folder.

**Acceptance criteria**

- `pnpm build` and `pnpm test` pass in CI on Windows, macOS and Linux.
- Extension runs in the Extension Development Host.

### M1 — Single-file live sync (local server)

**Tasks**

- protocol: envelope, encryption, sync and doc-update messages.
- core: RoomClient, DocRegistry, batching.
- server: routing only (no auth yet), in-memory rooms.
- extension: share one file; second VS Code window joins by pasting room ID and key; DocumentBinding both directions with drift guard.

**Acceptance criteria**

- Two windows edit the same file simultaneously with no lost or duplicated text [SY-1–3, SY-5].
- Convergence fuzz and binding tests pass.

### M2 — Presence

**Tasks**

- Awareness, colours, cursor and selection decorations with name labels, participants view, status bar, jump to participant.

**Acceptance criteria**

- Cursors stay correctly placed while others type above them [PR-1–3, PR-5, FL-1].

### M3 — Identity, invite links, approval and roles

**Tasks**

- GitHub sign-in, server auth, room creation, invite tokens, landing page, URI handler, join requests and approval, roles, removal, viewer enforcement.
- Freeze protocol v1 after this milestone (changes need approval).

**Acceptance criteria**

- Clicking an invite link opens VS Code and, after host approval, joins the room [IN-1–4, JN-1, JN-3, JN-4, PM-1, PM-3, PM-4].
- Viewers cannot change any file; server drops their updates.

### M4 — Folder and workspace sharing with protection

**Tasks**

- Manifest, CoEditFileSystemProvider, lazy file docs, binary and large files read-only, fs-op handling, host disk writes and autosave, external change sync.
- Protection rules from all four sources, placeholders, enforcement at every point, must-never-leak test suite.

**Acceptance criteria**

- A guest sees and edits a whole project; creates, renames and deletes sync [SH-1–3, SH-5, SH-7, SY-4].
- Must-never-leak suite passes for every enforcement point [SC-1–6, PS-6, GT-1].

### M5 — Resilience (MVP complete)

**Tasks**

- Reconnection with backoff, host grace period, read-only banner while host is away, pending update persistence, ping and RTT.

**Acceptance criteria**

- Pulling the network cable for 60 seconds loses no edits on any side [NW-1, PS-1, PS-2].
- MVP exit criteria in the PRD release plan are met; tag v0.1.0.

### M6 — Keep-alive rooms

**Tasks**

- Server storage, encrypted snapshot and update upload, host-away editing, joins paused while host is away, host return reconciliation with diff summary and approval, retention.

**Acceptance criteria**

- Guests edit for an hour with the host offline; the host returns, changes git pull results locally, approves, and both sets of changes are on disk [PS-3–5, PS-7].

### M7 — Git co-author credit

**Tasks**

- Attribution ledger, Git API integration, trailers, email resolution, ledger reset after commit.

**Acceptance criteria**

- A commit by the host after a three-person session contains correct Co-authored-by trailers for exactly the guests who changed the staged files [GT-2–4, GT-6].

### M8 — Run commands and masking

**Tasks**

- Run definitions, run permission, host confirmation, spawn and streaming, Pseudoterminal output, redactor with chunk-boundary handling, UI warning.

**Acceptance criteria**

- A guest runs `npm start`; the app uses the host’s `.env`; an intentionally printed secret appears masked for guests [RN-1–4, PM-2, SC-7, SC-8].

### M9 — Per-user undo

**Tasks**

- UndoManager per binding, context key, keybindings, fallback setting.

**Acceptance criteria**

- With two people typing in the same file, Ctrl+Z only ever reverses the presser’s own changes.

### M10 — Follow mode, comments, scope changes, link expiry

**Tasks**

- Continuous follow, bring everyone here, comment threads, adding and removing scope during a session, invite expiry and revocation.

**Acceptance criteria**

- [FL-2, FL-3, CM-1, CM-2, SH-4, SH-6, IN-5] all demonstrable; tag v0.5.0 (Beta).

### M11 — History replay and contribution stats

**Tasks**

- History log, history panel webview, author colouring, contribution summary, recording indicator, delete history.

**Acceptance criteria**

- Replaying a recorded session reproduces every intermediate state exactly [HI-1–4].

### M12 — v1.0 hardening

**Tasks**

- Low-data mode, connection quality, port sharing, file badges, change tint, anonymous guests, performance work, Open VSX publishing, documentation.

**Acceptance criteria**

- All PRD non-functional targets met; published to both marketplaces; tag v1.0.0.

## 14. Coding conventions

- TypeScript `strict: true`; no `any` except at validated boundaries; prefer `unknown` and narrow.
- Small modules with one responsibility; every exported function documented with a one-line comment.
- Every `Disposable` registered on `context.subscriptions` or a session-level disposable store; ending a session disposes everything it created.
- Async code: no floating promises (lint rule). Serial queues for anything that touches a document.
- Errors shown to users in plain language; technical detail goes to the CoEdit output channel.
- Feature flags in a single `features.ts` for unfinished milestones.
- Conventional commits (`feat:`, `fix:`, `test:` …).

## 15. Open questions for the product owner

- Final product name and VS Code publisher ID (affects URIs, setting names and command IDs).
- Licence: open source, open core or commercial.
- Build directly on Yjs as specified, or adopt Eclipse Open Collaboration Tools (MIT) as a base after a spike? This spec assumes building directly on Yjs; adopting OCT would change sections 6 and 7.
- Who hosts the default relay, and where.
- Keep-alive retention period (default 30 days).

## 16. Suggested CLAUDE.md for the repository

Save the following as `CLAUDE.md` at the repository root so Claude Code loads it automatically in every session. Keep this full specification in `docs/` and refer to it from there.

```
# CoEdit
Real-time collaborative editing extension for VS Code (Google Docs-style co-editing).
Full spec: docs/build-spec.md (technical) and docs/prd.md (product). Read both first.
 
## Non-negotiables
- Yjs for all sync. Never write custom sync logic.
- Host owns disk, Git and execution. Only the host runs Git.
- Protected files (.env, keys, .gitignore matches, .coeditignore) never leave the host.
- Room key only in link fragment, memory and SecretStorage. Never sent to the server.
- Validate every network message with zod.
- No native Node modules in the extension; no telemetry without opt-in.

 
## Layout
packages/protocol | core (no vscode imports) | extension | server | test-utils
 
## Workflow
- Work milestone by milestone (spec section 13). Do not start the next until tests pass.
- Log design decisions in DECISIONS.md.
- Ask before: changing locked decisions, protocol changes after M3, new dependencies

  with native code, new network endpoints.
 
## Commands
pnpm install | pnpm build | pnpm test | pnpm --filter extension dev | pnpm --filter server dev
```
