# CoEdit protocol v1

Frozen on 2026-12-07 at the end of M3. Any change needs owner approval and a new entry in `DECISIONS.md`. The source of truth is `packages/protocol`, and this page summarises it.

## Identity and HTTP

| Endpoint | Purpose |
|---|---|
| `POST /v1/auth/challenge` | Returns a signed challenge that expires after 60 seconds. |
| `POST /v1/auth` | Takes the device public key, the challenge, an Ed25519 signature of `coedit-auth-v1\n<server origin>\n<challenge>`, a display name and an optional GitHub token. Returns a session token valid for one hour. The user id is the first 12 bytes of BLAKE2b of the public key, in base64url. |
| `POST /v1/rooms` | Creates a room for the caller. Returns `roomId`, `hostToken` and a first invite. |
| `POST /v1/rooms/:roomId/invites` | Host only. Creates an invite with `ttlSeconds` or no expiry. |
| `DELETE /v1/rooms/:roomId/invites/:inviteId` | Host only. Revokes an invite. |
| `DELETE /v1/rooms/:roomId` | Host only. Ends the room and closes every connection. |
| `GET /j/:roomId` | Landing page that hands the invite link to VS Code without sending the fragment anywhere. |
| `GET /v1/health` | Health check. |
| `WS /v1/ws` | The relay. Binary frames only. |

Invite links have the form `https://<server>/j/<roomId>?i=<inviteToken>#k=<roomKey>`. An invite is checked only for people who are not yet members of the room. A guest the host already approved reconnects with any invite credential, even one that has expired or was revoked, until the host removes them. The landing page opens `vscode://<publisher>.coedit/join?s=<server>&r=<roomId>&i=<inviteToken>#k=<roomKey>`.

## Envelope

Every frame is a lib0-encoded envelope: `v`, `type`, `roomId`, `docId`, `from`, `to`, `seq`, `nonce` and `body`. Encrypted bodies use XChaCha20-Poly1305 with the room key and the encoded header as associated data. Bodies over 512 bytes are deflated before encryption. Control bodies are JSON and carry no nonce.

## Messages

| Type | Direction | Body |
|---|---|---|
| `hello` | client to server | protocol version, client version, session token, and either `host` with the host token or `invite` with the invite token |
| `join-pending` | server to guest | how long the server waits for the host |
| `join-request` | server to host | guest user id and profile |
| `join-cancelled` | server to host | guest user id, when the guest stops waiting |
| `join-decision` | host to server | guest user id, accept, and the role `editor` or `viewer` |
| `welcome` | server to client | own role, and every participant with role and profile |
| `participant-joined` | server to all | user id, role and profile |
| `participant-left` | server to all | user id |
| `role-set` | host to server | user id and the role `editor` or `viewer` |
| `role-changed` | server to all | user id and role |
| `remove` | host to server | user id. The server closes the connection and bans the user from the room |
| `store-read` | any member to server | `{docId}`. Asks for the stored state of a document in a keep-alive room |
| `store-doc` | server to the asker | `{docId, available, snapshotSeq, snapshot, updates: [{seq, envelope}], done}`. Stored envelopes in base64url, split over several messages when large. Only the first carries the snapshot. `available` is false when the room is not kept alive |
| `store-snapshot` | editor or host to server | `{docId, coversSeq, envelope}`. A sealed `doc-update` envelope holding the merged state, which replaces every stored update with a sequence number up to `coversSeq` |
| `sync-step1`, `sync-step2`, `doc-update` | encrypted, any to any | Yjs sync messages for `docId` |
| `awareness` | encrypted, any to any | y-protocols awareness update, with the room id as `docId` |
| `doc-open` | encrypted, guest to host | `{fileId}`. Asks the host to load a text file so a following `sync-step1` for that file gets an answer |
| `blob-read` | encrypted, guest to host | `{requestId, fileId}` for a binary or oversized file |
| `blob-data` | encrypted, host to guest | `{requestId, ok: true, data}` with base64 content up to 2 MiB, or `{requestId, ok: false, error}` |
| `save` | encrypted, guest to host | `{fileId}`. Asks the host to save the file to disk |
| `fs-op` | encrypted, guest to host | `{requestId, operation}` where the operation is `create {path, kind, content?}`, `rename {from, to}` or `delete {path}` |
| `fs-result` | encrypted, host to guest | `{requestId, ok: true}` or `{requestId, ok: false, error}` |
| `run-start` | encrypted, guest to host | `{requestId, commandId}`. Asks the host to run one of the commands it published. There is no field for a command string |
| `run-stop` | encrypted, guest to host | `{commandId}` |
| `run-output` | encrypted, host to all | `{commandId, runId, seq, stream, chunk}`. `stream` is `stdout` or `stderr`, `seq` counts up from 1 within a run, and `chunk` is at most 32,768 characters of already masked text |
| `run-state` | encrypted, host to all, or to the asker | `{commandId, runId, requestId, state, exitCode, startedBy}`. `state` is `running`, `exited`, `failed`, `stopped`, `denied` or `unavailable`. `denied` and `unavailable` answer one request and go only to the guest who sent it |
| `follow-me` | encrypted, host to all | `{}`. Asks everyone to follow the host until they move. Clients ignore it from anyone but the host |
| `comment-op` | encrypted, any member to host | `{requestId, operation}` where the operation is `add {fileId, start, end, body}`, `reply {threadId, body}`, `resolve {threadId, resolved}` or `delete {threadId, commentId}`. `start` and `end` are Yjs relative positions in the file's `content` text. Bodies are 1 to 10,000 characters |
| `comment-result` | encrypted, host to the asker | `{requestId, ok: true, threadId}` or `{requestId, ok: false, error}` with `not_found`, `forbidden` or `too_many` |

A profile is a display name and an optional verified GitHub account with login and avatar URL. The server drops `doc-update`, `sync-step2`, `save` and `fs-op` from viewers, and clients ignore them as well.

The file, run, follow and comment messages use the room id as `docId`. `follow-me`, `comment-op` and `comment-result` were added to v1 at M10 with the owner's approval. Viewers may send `comment-op`: the relay forwards it because it is not a write message, and the host decides. Anyone may add and reply. Editors, the host and the person who started a thread may resolve or reopen it. Only a comment's author or the host may delete it, and deleting the first comment deletes the thread. The host flushes pending document updates before it sends `comment-result`. File messages are sent directed to the host or to the asking guest. The run messages were added to v1 at M8 with the owner's approval. Clients accept `run-output` and `run-state` only from the host, and the host acts on `run-start` and `run-stop` only from people it has allowed to run commands. Their JSON bodies are validated with zod after decryption. Error codes are `not_found`, `protected`, `invalid_path`, `exists`, `forbidden`, `too_large` and `failed`. The host flushes pending document updates before it sends `blob-data` or `fs-result`, so the manifest change of a file operation always arrives before its result.

## Room document

The room document has the room id as its guid. Its `meta` map holds the protocol version, host user id, creation time, keep-alive flag and scope kind (`file`, `files`, `folder` or `workspace`). Its `manifest` map holds one entry per shared path, keyed by a random file id: `path`, `kind` (`text`, `binary` or `dir`), `size`, `readOnly` and `protected`. Paths are relative, use `/`, and never contain `..`, empty segments, control characters or `\:*?"<>|`. A protected entry is a placeholder: guests see the name, its size is 0, and the host never sends its contents. Each text file is its own Yjs document with the file id as its guid and the text in `content`. Its `users` map, added at M7 with the owner's approval, holds credit details keyed by user id: `name` and `email`, which may be null. Each editor writes their own entry. Only the host reads it, to credit contributors in Git, and like the rest of the room document it is end-to-end encrypted. Its `run` map, added at M8, holds the commands the host offers, keyed by a command id matching `[A-Za-z0-9_-]{1,64}`: `label`, `command`, `cwd` relative to the shared folder, `source` (`npm`, `task`, `launch` or `setting`), `state` (`idle` or a run state) and `startedBy`. Its `runners` map holds `true` for each user id the host allows to run commands. Only the host writes these two maps and it writes them back if anyone else changes them. They are for display: the host decides from its own memory. Its `comments` map, added at M10, holds comment threads keyed by thread id: `fileId`, `start` and `end` relative positions, `resolved`, and `comments`, a list of 1 to 200 entries with `id`, `userId`, `name`, `body` and `createdAt`. A room holds at most 2,000 threads. Only the host writes this map, applying `comment-op` requests and its own changes, and it writes its own copy back if anyone else changes the map.

## Close codes

| Code | Reason |
|---|---|
| 4400 | invalid hello |
| 4401 | unauthorized session or invite |
| 4402 | declined by the host |
| 4403 | room full |
| 4404 | room not found |
| 4405 | removed by the host |
| 4406 | the host did not answer in time |
| 4408 | hello timeout |
| 4409 | the same user is already connected |
| 4410 | the host is offline |
| 4411 | the room ended |
| 4426 | unsupported protocol version |
| 4429 | rate limited |

## Liveness and reconnection

The relay sends a WebSocket ping frame to every socket every 15 seconds and terminates a socket that did not answer the previous one. Clients may send their own ping frames to measure round-trip time. Neither uses an envelope message.

When the host's socket closes, the relay keeps the room for the host grace period (300 seconds by default) and sends `participant-left` for the host. A host who rejoins with the same host token is admitted without approval. When the grace period ends without the host, the relay closes every connection in the room with 4410 and deletes the room. A known member who reconnects with the same credential is readmitted without approval, receives a new `welcome`, and should send sync-step1 for every open document.

## Keep-alive rooms

The host turns keep-alive on or off with `PATCH /v1/rooms/:id` and `{"keepAlive": true}` or `false`, using the host's session token. The relay answers 501 when it has no storage. While keep-alive is on, the relay stores every `doc-update` and `sync-step2` envelope it routes from an editor or the host, byte for byte. Each envelope is sealed with its own header as associated data, so any member can open it later. The relay cannot read it. The room record survives a relay restart, the host grace period does not apply, and guests the host has not approved yet are refused with 4410 until the host returns. Rooms with no activity for the retention period (30 days by default) are deleted with everything stored for them, and so is a room the host deletes or switches keep-alive off for.

Compaction is done by clients. A member reads the stored state with `store-read`, merges it with its own state, and sends a `store-snapshot` that covers the highest sequence number it read. The relay checks that the snapshot is a well-formed envelope from that member for that room and document, and that the member can edit. Updates stored after the read keep higher sequence numbers and survive. An older snapshot never replaces a newer one.

