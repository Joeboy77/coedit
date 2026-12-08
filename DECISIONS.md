# Decisions

Each entry records the date, the decision, the reason and the alternatives considered. Owner decisions are marked.

## 2026-12-07. Build directly on Yjs (owner, D1)

- **Decision:** CoEdit builds its own extension and relay directly on Yjs and y-protocols.
- **Reason:** Full control over the protocol, encryption, keep-alive storage and protection rules, as the build spec assumes.
- **Alternatives:** Fork or extend Eclipse Open Collaboration Tools after a two-week evaluation.

## 2026-12-07. Final name CoEdit (owner, D2)

- **Decision:** The product is named CoEdit and its code identifier is `coedit`. The publisher ID is chosen when publishing is set up, and until then `coedit` is a placeholder held in `packages/extension/src/constants.ts` and the extension manifest.
- **Reason:** The owner likes the working name.
- **Alternatives:** Choose a new name before M3.

## 2026-12-07. MIT licence, fully open source (owner, D3)

- **Decision:** All of CoEdit is open source under MIT.
- **Reason:** Trust for a tool that sees source code, and ease of adoption. Matches Yjs.
- **Alternatives:** Open core, Apache-2.0, AGPL-3.0, commercial.

## 2026-12-07. One hosted relay region (owner, D4)

- **Decision:** The CoEdit team hosts one relay region. The provider and region are chosen at deploy time, so the relay ships as a portable Docker image.
- **Reason:** Keeps the default experience zero-setup while staying cheap to run.
- **Alternatives:** Self-host only, or several regions.

## 2026-12-07. Keep-alive retention of 30 days (owner, D5)

- **Decision:** Keep-alive rooms with no connection for 30 days are deleted.
- **Reason:** The PRD's proposal. Covers holidays without keeping data indefinitely.
- **Alternatives:** 7 or 90 days.

## 2026-12-07. No sign-in for anyone (owner, D6 and D10)

- **Decision:** Hosts and guests use CoEdit without an account. On first use CoEdit asks for a display name and credit email, prefilled from git config, and creates an Ed25519 device key stored in SecretStorage. The server authenticates by challenge and signature. Host approval is always required and cannot be turned off. GitHub sign-in is optional and adds an avatar and a verified badge.
- **Reason:** The owner wants anyone with CoEdit installed to join from a link and an approval.
- **Consequences:** Replaces the build spec's locked GitHub identity decision and PRD JN-1. Removes the `coedit.requireApproval` and `coedit.allowAnonymous` settings. Abuse limits move to per-key and per-IP rate limits. A new machine is a new identity.
- **Alternatives:** GitHub sign-in for everyone. Sign-in for hosts only.

## 2026-12-07. History recording on by default (owner, D7)

- **Decision:** History recording is on by default, with a visible indicator, host control per room and deletion.
- **Reason:** The PRD's proposal. Replay and stats are only useful if recording is on.
- **Alternatives:** Off by default.

## 2026-12-07. Gitignored files hidden from guests (owner, D8)

- **Decision:** Locked placeholders appear only for files protected by built-in rules, `.coeditignore` or the `coedit.protectedPatterns` setting. Files protected only by `.gitignore` are hidden entirely.
- **Reason:** Otherwise every guest's explorer would list `node_modules` and build output as locked entries.
- **Alternatives:** Placeholders for every protected file.

## 2026-12-07. Node 22 LTS (owner, D9)

- **Decision:** The server and tooling target Node 22, with `engines` set to `^22.13.0` and `engine-strict` on.
- **Reason:** Node 20, named in the spec, is past end of life. Node 22 is a supported LTS line with wide hosting support.
- **Alternatives:** Node 24 LTS.

## 2026-12-07. No comments in code (owner)

- **Decision:** Source and test files contain no comments. `scripts/checkComments.ts` parses every file with the TypeScript compiler and fails on any comment. ESLint runs with `noInlineConfig`, so disable directives are impossible.
- **Reason:** The owner wants meaning carried by names, types and tests. This overrides build spec section 14.
- **Alternatives:** One-line comments on exported functions, as the spec proposed.

## 2026-12-07. TypeScript 6.0 rather than 7.0

- **Decision:** Pin TypeScript to `~6.0.3`.
- **Reason:** typescript-eslint supports TypeScript below 6.1, and TypeScript 7's native compiler does not offer the JavaScript API that typescript-eslint and the comment checker use.
- **Alternatives:** TypeScript 7 with type-aware linting turned off. Revisit when typescript-eslint supports 7.

## 2026-12-07. Internal packages export TypeScript source

- **Decision:** `@coedit/protocol`, `@coedit/core` and `@coedit/test-utils` export `src/index.ts` directly, with `moduleResolution: bundler`. Only the extension and server are bundled, by esbuild.
- **Reason:** No build step or project references between packages, so a change in core is visible everywhere immediately.
- **Alternatives:** Compile each package with `tsc --build` and project references.

## 2026-12-07. Plain node:http for the relay's HTTP API

- **Decision:** The relay uses `node:http` with a small route table instead of a web framework.
- **Reason:** The API is small (build spec 6.2). Fewer dependencies, and full control over logging, because framework request logs would record invite tokens that appear in URLs.
- **Alternatives:** Fastify, Express.

## 2026-12-07. Server bundled as one CommonJS file

- **Decision:** esbuild bundles the relay and its dependencies into `dist/main.cjs`. The Docker runtime image contains only that file. It started as an ES module bundle, which crashed at startup because `ws` is CommonJS and loads Node built-ins with `require`.
- **Reason:** Small image, no runtime dependency install. Native `better-sqlite3` arrives at M6 and will be installed in the image as an external dependency then.
- **Alternatives:** Ship `node_modules` in the image.

## 2026-12-07. Extension tests through @vscode/test-cli with Mocha

- **Decision:** Integration tests run in a downloaded VS Code through `@vscode/test-cli`, with Mocha's BDD style. Unit tests everywhere else use Vitest.
- **Reason:** Code that imports vscode can only run inside the extension host, where the supported runner is Mocha.
- **Alternatives:** A Vitest runner inside the extension host, which has no official support.

## 2026-12-07. Minimum VS Code version 1.100

- **Decision:** `engines.vscode` is `^1.100.0`.
- **Reason:** Recent enough for the APIs the spec needs, and old enough to cover VS Code-based editors that lag behind, such as Cursor and VSCodium.
- **Alternatives:** Track the latest stable version.

## 2026-12-07. XChaCha20-Poly1305 AEAD with the header as associated data

- **Decision:** Envelope bodies are encrypted with libsodium's `crypto_aead_xchacha20poly1305_ietf` using a 24-byte random nonce. The encoded cleartext header is the associated data.
- **Reason:** The spec names XChaCha20-Poly1305, but libsodium's `secretbox` is XSalsa20-Poly1305. The AEAD form uses the named cipher and also stops the relay from altering the type, room, document, sender, recipient or sequence of a message without detection.
- **Alternatives:** `crypto_secretbox_easy` with an unauthenticated header.

## 2026-12-07. Clients set the sender and the relay verifies it

- **Decision:** Each client writes its own user id in `from`. The relay drops any frame whose `from` differs from the connection's identity, and forwards accepted frames byte for byte.
- **Reason:** The header is authenticated by encryption, so the relay cannot rewrite `from` without breaking it. Verifying instead of overwriting keeps that guarantee and means the relay never re-encodes frames.
- **Alternatives:** The relay overwrites `from`, as the spec describes, which would require an unauthenticated header.

## 2026-12-07. Compression inside the ciphertext, bounded on the way in

- **Decision:** Payloads larger than 512 bytes are deflated with fflate when that makes them smaller. A flag byte inside the ciphertext records the format. Inflation stops at 16 MiB.
- **Reason:** Compression must happen before encryption to have any effect. The bound stops a decompression bomb from a malicious participant.
- **Alternatives:** pako, or the platform `CompressionStream`, which is asynchronous.

## 2026-12-07. Symmetric two-way sync on registration

- **Decision:** When a client registers a document it broadcasts its state vector. Every peer answers with the missing updates and sends its own state vector back to that client, which answers in turn.
- **Reason:** The convergence fuzzer found that a relay can deliver several frames in one burst, so messages that arrive between joining and registering documents are lost. With the earlier design, a peer's request for a rejoining client's offline edits was among them. Making every registration a complete two-way exchange removes the dependence on timing. This matches how y-protocols syncs.
- **Alternatives:** Push state to peers on `participant-joined`, which the fuzzer showed is racy.

## 2026-12-07. Protocol additions before the M3 freeze

- **Decision:** Added a `welcome` message from the relay with the current participant list. In M1 the first `hello` for an unknown room creates it. Clients drop frames whose per-sender sequence number does not increase.
- **Reason:** A joining client needs to know who is present. Room creation through `POST /v1/rooms` arrives with identity in M3. Sequence checks stop the relay from replaying old frames.
- **Alternatives:** Infer participants from traffic.

## 2026-12-07. Document binding by version-checked reconciliation

- **Decision:** The binding sends keystrokes into the shared text directly while idle. A remote change is applied as one diff-based `WorkspaceEdit`, and change events are ignored while it is in flight. When it resolves, edits the user made meanwhile are recovered by diffing against the right base and mapping them through the remote changes. Diffs never split a CRLF pair or a surrogate pair.
- **Reason:** Echo suppression with an `applyingRemote` flag loses keystrokes that land while an edit is in flight. VS Code rejects a `WorkspaceEdit` whose document version is stale, as an integration test now pins, so each apply either fully succeeds or fully fails, and reconciliation is exact. The binding fuzzers check convergence and that no typed text is lost or duplicated.
- **Consequence:** A remote insertion inside a run of identical characters can be placed at an equivalent position. The text is identical, but a local cursor may end up on the other side of the inserted character.
- **Alternatives:** The spec's flag plus a drift guard. Matching echoes by content.

## 2026-12-07. Single-file sharing scope for M1

- **Decision:** In M1 a guest gets a `coedit:` file system holding the one shared file, opened directly without a workspace folder. Saving on the guest acknowledges without writing anywhere, because the host owns the disk. Each window uses a random user id, and invites are pasted as `roomId#k=key` codes.
- **Reason:** These are the smallest pieces that make M1 testable end to end. Workspace folders, host disk writes, device identity and invite links arrive in M3 and M4.
- **Alternatives:** Build the full file system provider now, which belongs to M4.

## 2026-12-07. Known limit: one update must fit in one relay frame

- **Decision:** Recorded as a limit to fix by M4. An update is sent in one frame, and the relay caps frames at 1 MiB after compression and encryption.
- **Reason:** Typical edits are tiny, and source text compresses well, but the first sync of a file near the 2 MB size limit could exceed the cap.
- **Plan:** Split large updates into chunks, or raise the cap for sync answers, when folder sharing lands in M4.

## 2026-12-07. Fuzzing with fast-check

- **Decision:** Convergence and binding properties use fast-check. `FUZZ_RUNS` controls the number of scenarios, from 60 to 150 on every push and 20,000 nightly in CI.
- **Reason:** Shrinking gives minimal counterexamples, which found the sync race above within seconds.
- **Alternatives:** Hand-written random loops with seeds.

## 2026-12-07. Presence on y-protocols awareness, checked per sender

- **Decision:** Presence uses the y-protocols awareness protocol on the room document. Updates travel encrypted as `awareness` messages with the room id as document id. Each awareness client id is owned by the first user id that sends it. An update is dropped whole if it claims a client owned by someone else, touches our own client, carries a state whose `user.id` is not the sender, or fails the zod schema. Only the owner may clear a state, and a participant's states are removed when the relay reports that they left.
- **Reason:** The awareness protocol already handles clocks and timeouts. The ownership checks stop one participant from moving or deleting another's cursor, which the relay cannot prevent because it only sees ciphertext.
- **Alternatives:** A custom presence message, which the non-negotiables rule out.

## 2026-12-07. Presence exchange on first contact

- **Decision:** Local state is broadcast at most once per 80 ms, leading and trailing. When a client sees a new awareness client for the first time, it answers the sender directly with its own state.
- **Reason:** A newcomer may miss broadcasts sent before it registered its handlers. Answering on first contact gives both sides each other's state without a separate query message, in the same way as the symmetric document sync.

## 2026-12-07. Participant colours

- **Decision:** Twelve colours chosen to keep contrast in light and dark themes. Each user id hashes (FNV-1a) to a preferred colour, and ids are assigned in sorted order with linear probing, so everyone in a room computes the same distinct colours. The colours are contributed as theme colours `coedit.participantN` and `coedit.participantNSelection` (25% alpha), so themes can override them.
- **Reason:** Every client must agree on colours without coordination, and users of high-contrast themes need control over them.

## 2026-12-07. Display name

- **Decision:** The name others see comes from the `coedit.displayName` setting, then Git `user.name`, then the system user name. Names are trimmed, whitespace is collapsed, and they are capped at 64 characters.
- **Reason:** No sign-in is required (D6). The Git name is usually the name people want to be seen by.

## 2026-12-07. Device sign-in by challenge and signature

- **Decision:** `POST /v1/auth/challenge` returns an HMAC-signed challenge that lasts 60 seconds. `POST /v1/auth` takes the device public key and an Ed25519 signature over a fixed context, the server origin and the challenge. Each challenge works once. The user id is derived from the public key, and the session token is HMAC-signed, lasts one hour and carries the user id and profile. The server keeps no account store.
- **Reason:** Signing over the server origin stops a malicious server named in a forged invite from relaying a real server's challenge to a guest and signing in as them. Signed challenges and tokens need no database while rooms are in memory.
- **Consequence:** Tokens issued before a restart stop working unless `SERVER_SECRET` is set, and clients sign in again.
- **Alternatives:** Timestamped signatures without a challenge. Signing only the challenge, which allows the relay attack above.

## 2026-12-07. Rooms, invites and approval on the relay

- **Decision:** Rooms live in memory in a `RoomDirectory`. Host and invite tokens are stored only as SHA-256 hashes and compared in constant time. Invites last seven days by default, at most 50 per room, and can be revoked by id. A guest with an invite waits in a pending state, where every frame is dropped, until the host sends `join-decision`. The server gives up after two minutes. Approved guests rejoin without asking again, and removed guests are banned from the room. Empty rooms are deleted after `HOST_GRACE_SECONDS`.
- **Reason:** No guest is ever admitted without the host, as D6 requires, and a leaked invite alone gives no access. Revocation by id keeps invite tokens out of URLs that might be logged.
- **Alternatives:** Revoking by token in the path, as the spec suggested. `PATCH /v1/rooms/:id` is deferred to M6, because keep-alive is its only remaining setting now that approval and anonymous access are not optional.

## 2026-12-07. Roles enforced on both sides

- **Decision:** Roles are `host`, `editor` and `viewer`. The server drops `doc-update` and `sync-step2` from viewers, and clients ignore those from viewers too. A viewer's file is mounted with read-only permissions, which VS Code honours in the editor while remote edits still apply. Only the host may send `join-decision`, `role-set` and `remove`.
- **Reason:** The server enforces what it can see, and clients do not trust the server alone.

## 2026-12-07. Profiles come from the server

- **Decision:** A profile is a display name plus an optional verified GitHub account. The server sets the profile in the session token, and `welcome` and `participant-joined` carry each participant's profile. The extension shows names and badges from these messages, not from presence.
- **Reason:** Presence is written by each client, so a participant could claim any name there. The server-issued profile is the one people can trust.

## 2026-12-07. Optional GitHub linking

- **Decision:** "CoEdit: Link GitHub Account" uses VS Code's GitHub authentication with the `read:user` scope. When linked, the extension sends the token with sign-in, and the server calls `GET /user` once to read the login and avatar, then forgets the token. Join requests show "GitHub: login", and the Participants view shows the avatar in its tooltip.
- **Reason:** D10 makes GitHub optional and limits it to an avatar and a verified badge. Verifying on the server means the badge cannot be forged by a client.
- **Consequence:** The server makes one outbound call to GitHub per linked sign-in. `GITHUB_API_URL` makes this testable and replaceable.

## 2026-12-07. Invite links and the landing page

- **Decision:** Invite links are `https://<server>/j/<roomId>?i=<inviteToken>#k=<roomKey>`. The landing page has a strict content security policy with a fresh nonce, sends no referrer, clears the address bar with `history.replaceState`, and only builds the `vscode://` link from the fragment. The extension asks for confirmation before using a server other than the configured one. Room keys are kept in SecretStorage while a session is active and deleted when it ends.
- **Reason:** The room key must never reach the server (non-negotiable), and a link from an unknown server deserves a warning.

## 2026-12-07. Rate limits

- **Decision:** Token buckets in memory: 30 challenges and sign-ins per minute per address, 10 rooms per minute per user and per address, and 20 join requests per minute per user and per address. The bucket table is capped at 100,000 keys. `TRUST_PROXY` makes the relay read `X-Forwarded-For`.
- **Reason:** These stop abuse without an account system, as D10 moves abuse limits to the server.

## 2026-12-07. Protocol v1 frozen

- **Decision:** The wire protocol is frozen as described in `docs/protocol-v1.md`. Later changes need owner approval.

## 2026-12-07. File messages added to protocol v1

- **Decision:** With the owner's approval, protocol v1 gains six encrypted messages: `doc-open`, `blob-read`, `blob-data`, `save`, `fs-op` and `fs-result`. The version stays at 1. The relay treats `save` and `fs-op` as writes and drops them from viewers.
- **Reason:** Folder sharing needs lazy file loading, binary reads and host-validated file operations. No released client speaks v1 yet, so adding messages breaks nobody.
- **Alternatives:** Bump to v2, which would add a negotiation step before any release needs one.

## 2026-12-07. Relay frame cap raised to 4 MiB

- **Decision:** `MAX_MESSAGE_BYTES` defaults to 4 MiB. Text files over 2 MiB and binary files over 2 MiB stay on the host as read-only or unavailable. This closes the known limit "one update must fit in one relay frame".
- **Reason:** The first sync of a 2 MiB file, or a 2 MiB blob in base64, needs up to about 2.7 MiB. Raising a server default needs no protocol change.
- **Alternatives:** Split updates into chunks, which needs a new message and reassembly on every client.

## 2026-12-07. One host file service for files and folders

- **Decision:** Every share has a root folder and an optional list of files. Sharing one file uses its workspace folder, or its parent folder, as the root and lists only that file, so guests see its real relative path. The host builds the manifest breadth-first, caps it at 20,000 entries, loads a text file only when a guest sends `doc-open` or the host focuses it, and serves binary files through `blob-read`. Guest edits are saved 1.5 seconds after the last change when `coedit.autoSaveSharedFiles` is on, and on every guest save. A file system watcher applies outside changes to closed files as host transactions and adds or removes manifest entries. Deletes requested by guests go to the host's trash. Symbolic links are never shared or followed, whether they exist at the start or appear later. When the watcher reports an event for the root or for a known folder, which macOS does when it coalesces many changes, the host rescans the scope after 250 ms.
- **Reason:** One code path for every scope means one place to enforce protection, and lazy loading keeps large projects cheap.

## 2026-12-07. Protection is enforced only by the host

- **Decision:** The host classifies every path as shared, hidden or protected before it enters the manifest, and checks again on every `doc-open`, `blob-read` and `fs-op`. File operations are refused for viewers, for paths that fail normalisation, for hidden or protected paths, for folders that contain protected paths, and when the share is a single file. A guest edit, creation, rename or deletion of a `.gitignore` or `.coeditignore` takes effect only after the host accepts a modal prompt. If the host declines, the last accepted rule text stays in force.
- **Reason:** Spec section 8.4. Guests can never be trusted to filter secrets, and the rule files themselves decide what is secret.

## 2026-12-07. Guest workspace folder and restore after a reload

- **Decision:** A guest gets a `coedit://<roomId>/` workspace folder when `coedit.addWorkspaceFolder` is on (the default). Before adding it, CoEdit stores the invite and room key in SecretStorage as `coedit.restore`. On activation it rejoins only if that room's folder is in the workspace, and removes `coedit:` folders of other rooms. The relay readmits a known member without asking the host again. The record expires with the invite after 7 days and is deleted when the session ends for any reason other than the window closing. URI authorities are compared case-insensitively because VS Code lowercases them.
- **Reason:** Adding the first workspace folder restarts the extension host, so the session has to survive a restart without a second approval.
- **Alternatives:** Keep guests on loose files and a quick pick only, which the setting still allows.

## 2026-12-07. Redacting logger

- **Decision:** Every extension log line and every error shown to the user passes through one redactor. It removes session tokens, host tokens, invite tokens and room keys registered when a session starts, plus any `#k=` fragment, `i=` parameter, bearer credential or 32-character token it finds.
- **Reason:** Logs are often pasted into bug reports, and the room key must never leave memory and SecretStorage.

## 2026-12-07. Scope of the must-never-leak suite in M4

- **Decision:** M4 tests the enforcement points that exist now: manifest, `doc-open`, `blob-read`, `fs-op`, rule-file changes, error messages and logs. Each test plants a marker string in secret files and asserts it never reaches a guest, the relay log or the extension log. Run output, history and keep-alive upload get their tests in the milestones that build them.
- **Reason:** A test for a feature that does not exist yet would prove nothing.

## 2026-12-07. Heartbeat and round-trip time use WebSocket ping frames

- **Decision:** The relay pings every socket every 15 seconds and terminates one that did not answer the previous ping. Clients send their own WebSocket ping every 15 seconds, measure the round-trip time from the pong, and treat a missing pong as an abnormal closure. The round-trip time is shown only to the participant it belongs to, in the status bar tooltip and the participants view.
- **Reason:** Ping and pong frames are part of WebSocket, so the protocol stays as it was locked in M3. Sharing everyone's round-trip time would need a presence field.
- **Alternatives:** `ping` and `pong` messages in the envelope, which change the protocol after M3.

## 2026-12-07. Reconnection policy

- **Decision:** `RoomClient` reconnects after an abnormal closure, a missed pong, a hello timeout, rate limiting and any close code below 4000 except 1002, 1003, 1007, 1008, 1009 and 1010. It waits with equal jitter, half the ceiling plus a random half, where the ceiling starts at 0.5 seconds and doubles up to 30 seconds. It gets a fresh session token before each attempt. A `duplicateUser` close is retried only while reconnecting, because the relay may still hold the old socket. After the relay welcomes it back, every open document sends sync-step1, so Yjs state vectors carry only the missing edits in each direction, and presence is announced again.
- **Reason:** Spec section 8.14 and PRD NW-1. Every other close code is a decision by the host or the relay that a retry cannot change.

## 2026-12-07. Host grace period lives in the relay router

- **Decision:** When the host leaves a room, the router keeps the room for `HOST_GRACE_SECONDS` (default 300). Guests stay connected and learn that the host left from `participant-left`. They see a warning, and shared files become read-only until the host returns. Guests can still type while only their own connection is down, because the host is still there to receive the edits. If the host does not return in time, the router closes every guest with `hostOffline` (4410) and deletes the room. A known member who rejoins during the grace period restarts the timer for the time that remains.
- **Reason:** PRD J4 and PS-2. The relay already knows who is connected, so no new message is needed.

## 2026-12-07. Pending edits survive a reload

- **Decision:** While a guest's connection or the host is away, the guest writes the full Yjs state of each open file to `globalStorage/pending/<roomId>/<fileId>.yjs` half a second after each change. When the guest opens that file again in the same room, the stored state is applied before syncing. The folder is deleted 10 seconds after the link is back, and when the session ends for any reason other than the window closing. Room and file ids are checked against `[A-Za-z0-9_-]{1,64}` before they become paths.
- **Reason:** A window reload during an outage would otherwise lose edits the host has not received. Applying the whole state is safe because Yjs ignores updates it already has.
- **Alternatives:** Store only the incremental updates, which saves disk but needs a log that has to be compacted.

## 2026-12-07. The shared root is matched by its real path too

- **Decision:** The host resolves the shared root with `realpath` and accepts paths below either the root as given or its real path. On Windows the comparison ignores case.
- **Reason:** Watchers can report a different spelling of the same folder than the one that was shared: a Windows 8.3 short name such as `RUNNER~1`, a different drive letter case, or `/private/var` for `/var` on macOS. The host then ignored outside changes to the folder. Open editors keep the spelling they were opened with, so the root as given has to keep matching too.

## 2026-12-07. A declined rule change holds until the disk shows something new

- **Decision:** As soon as a guest edits `.gitignore` or `.coeditignore`, the host keeps using the last accepted rules for that file until the host answers. If the host declines, the host remembers the declined text. Later watcher events for that file change nothing while the disk still holds the declined text. Only different text on the host's disk ends the hold. A second event for the same path waits for the pending answer.
- **Reason:** Windows reports one save as several change events. The second event looked like a change made on the host's own disk and lifted the hold, which exposed a protected file to the manifest. A rescan while the prompt was open could also apply the guest's rules early.

## 2026-12-07. A document change that matches the shared text is not typing

- **Decision:** The binding sends nothing when a document change leaves the document equal to the shared text. That covers a change while idle, and a change during a remote apply that VS Code then refused.
- **Reason:** VS Code can reload a `coedit:` document from the file system provider while a remote edit is in flight. The reload already contains the remote text, VS Code rejects the edit as stale, and the binding used to send the difference back as if the user had typed it. Every participant then saw the remote line twice.

## 2026-12-07. Keep-alive storage on Postgres or SQLite (owner)

- **Decision:** The relay stores keep-alive data through one `KeepAliveStore` interface with two backends. When `DATABASE_URL` is set, it uses Postgres through `pg`, which is pure JavaScript; the owner's deployment uses Neon. Otherwise it uses `node:sqlite` at `DB_PATH`. Each room is one row with its membership state as JSON, plus `doc_snapshots` and `doc_updates` tables that hold only ciphertext. A snapshot covers every update up to its sequence number. Saving it deletes those updates, and an older snapshot never replaces a newer one. Postgres table names take a validated prefix, so tests run in throwaway tables and drop them afterwards.
- **Reason:** The owner chose Neon for production. SQLite keeps self-hosting and the test suite free of any database account, and neither backend needs a native module.
- **Alternatives:** `better-sqlite3`, which is native. Separate `members` and `invites` tables, which would add joins for data that is always read and written as a whole.

## 2026-12-07. Keep-alive wire design (owner approved additions to v1)

- **Decision:** The relay stores the `doc-update` and `sync-step2` envelopes it already routes, byte for byte, instead of receiving a separate upload. Clients read stored state with `store-read`, answered by one or more `store-doc` messages, and compact it with `store-snapshot`, whose `coversSeq` is the highest sequence number the client read. Keep-alive is switched with `PATCH /v1/rooms/:id`. Keep-alive rooms skip the host grace period, survive relay restarts, and refuse new guests until the host returns. Each room is capped at `KEEP_ALIVE_MAX_ROOM_MB`, 256 by default. Past the cap the relay stops storing until compaction frees space, and keeps forwarding live traffic.
- **Reason:** Envelopes are sealed with their header as associated data, so only whole envelopes can be opened later. Storing what is already routed costs no extra bandwidth. Letting clients name what a snapshot covers means updates the snapshot has not seen are never deleted.
- **Alternatives:** A server-chosen compaction point, which can delete updates that are still in flight to the compacting client.

## 2026-12-07. The host merges a kept room through Yjs, not a text merge

- **Decision:** While a room is kept, the host saves each loaded file's Yjs state together with the text last written to or read from disk. It saves after each disk write, two seconds at most behind, and when the session ends. On return the host rebuilds each document from that saved state. If the disk changed since, it applies the disk changes as edits, rebased through any text the host had typed but not saved. Then it applies the stored room history. Yjs merges both sides, and the result keeps every change from the host and the guests. Files that have no saved state use the stored text, and the review shows them as changed by guests.
- **Reason:** PRD PS-4 and the risk "merging keep-alive changes with local disk changes". Rebuilding from the same history the guests hold means no text is inserted twice, and the host's own edits become ordinary updates that reach the guests.
- **Alternatives:** A line-based three-way merge with conflict markers, which can leave a file that does not compile and loses the shared history.

## 2026-12-07. Nothing reaches the host's disk before the host approves

- **Decision:** On return, CoEdit shows one summary, such as "Kofi and Ama made 37 changes in 5 files while you were away", with the files and which of them were merged with the host's own changes. Review Changes opens VS Code's multi-file diff, comparing each file on disk with the merged result. Apply Changes writes the files. Cancel disconnects, changes nothing on disk, and leaves the room running for the guests. Open editors receive the merged text before CoEdit starts syncing, so an editor never pushes old text back.
- **Reason:** PRD PS-5 and the M6 task to write only after approval.

## 2026-12-07. Resuming a kept room

- **Decision:** A kept room's server address, room id, host token, invite token, key, root and scope are kept in VS Code secret storage, at most 20 rooms for at most 30 days. When VS Code opens a folder that has a kept room, CoEdit offers Resume Hosting or End Room. `CoEdit: Resume a Kept Room` lists every kept room. `CoEdit: End Session` in a kept room asks whether to leave it running or end it for everyone. Ending deletes the room and everything the server stored. A room the server no longer knows is forgotten with a message. Extension shutdown waits for the saved state to be written.
- **Reason:** The host token and key must stay in memory and secret storage only.

## 2026-12-07. Guests in a kept room keep editing while the host is away

- **Decision:** When the room meta says `keepAlive`, guest files stay editable while the host is away. A guest opening a file while the host is away loads it from the relay's store. A file the store does not have, creating, renaming and deleting files, and reading binary files fail at once with "The host is away". Joining reads the stored room document as well as asking the peers, so an existing member can rejoin while the host is away. Editors compact the documents they hold every 200 updates or 5 minutes. The host compacts every loaded document when keep-alive is switched on and whenever it loads one.
- **Reason:** The relay cannot read files, and only the host's computer has the disk. This confirms the plan's departure: guests edit only files whose shared document already exists on the server.

## 2026-12-07. Storage backends load only when chosen

- **Decision:** The relay imports the SQLite or Postgres module only when keep-alive storage is configured.
- **Reason:** The VS Code integration tests bundle the relay. Loading `node:sqlite` at import time would tie every test to the Node version inside VS Code, and a relay without storage should not load either backend.

## 2026-12-07. Credit details travel in the room document (owner)

- **Decision:** Each editor writes `{ name, email }` for their own user id into the room document's `users` map when they join or become an editor. The email is the one they set in CoEdit, or null. It is end-to-end encrypted, so the relay never sees it, but other participants in the room can.
- **Reason:** The owner chose this over a host-only message. Build spec section 5 already sketches a `users` map, so this is an additive change to protocol v1.
- **Alternatives:** A directed `credit` message to the host only. Crediting only GitHub-linked guests.

## 2026-12-07. The host attributes edits by the relay-checked sender

- **Decision:** The host credits the sender of every live `doc-update` that changes a file, and remembers the Yjs client ids in it. A `sync-step2` credits the remembered owners of the content it brings, so edits that reach the host through another guest are still credited to their author. Edits returned from keep-alive storage credit their stored senders. The host's own edits are never credited. The ledger maps each file's real path to the people who changed it, with their name, email and GitHub login, and lives in global storage, so the host can commit after the session ends.
- **Reason:** The relay rejects any envelope whose sender is not the socket's user, so the sender is trustworthy. A `clients` map written by clients, as the build spec sketches, could be filled in by anyone in the room.
- **Alternatives:** The build spec's `clients` map in the room document.

## 2026-12-07. Co-author trailers follow the staged files

- **Decision:** While `coedit.autoCoAuthors` is on, which is the default, staging files rewrites the CoEdit lines in the commit message box. It adds `Co-authored-by: Name <email>` for everyone who changed a staged file and removes lines CoEdit added for people who no longer apply. It never touches lines the host wrote and never adds an email the message already has, ignoring case. If the host deletes a line CoEdit added, CoEdit does not add it again before the next commit. `CoEdit: Commit with Co-authors` updates the message and starts a commit. The email comes from the guest's CoEdit setting, then their public GitHub email, then `ID+login@users.noreply.github.com`. The last two need one unauthenticated request per login to `api.github.com/users/<login>`, which the owner approved. A guest with no email is skipped with a hint.
- **Reason:** Build spec 8.8, PRD GT-2 to GT-4 and J5.

## 2026-12-07. Only a new commit clears credit

- **Decision:** When HEAD moves to a commit whose parents include the previous HEAD, CoEdit clears the files that were staged and the files that commit changed. Checkouts, resets and rebases clear nothing.
- **Reason:** A checkout keeps uncommitted work, and its credit has to stay with it.

## 2026-12-07. Run messages are part of protocol v1 (owner)

- **Decision:** `run-start`, `run-stop`, `run-output` and `run-state` are encrypted v1 messages. Guests send only a command id. The commands themselves, who may run them and their state live in the room document's `run` and `runners` maps.
- **Reason:** The owner chose to add them to v1 rather than wait for v2, since M8 needs them and no client is released yet.

## 2026-12-07. Run permission is enforced by the host (owner)

- **Decision:** The host keeps who may run commands in memory and mirrors it to the `runners` map for display. Permission is off by default, separate from the editor role, and granted only after a plain warning that someone who can edit and run code could print secrets. The first run of each command by each guest needs the host's answer: Allow, Always Allow This Session, or Deny. Grants last for the session.
- **Reason:** The owner chose host enforcement over a relay-side flag. The relay cannot read the commands and should not decide what runs on the host's computer.
- **Alternatives:** A `canRun` flag in `join-decision` and `role-set`, as the build spec sketches.

## 2026-12-07. Masks name the secret

- **Decision:** A masked value reads `••••[KEY_NAME]`, using the variable name from a dotenv file, the key from a JSON file, or the file name for keys and bare tokens. Matches of `coedit.redactPatterns` read `••••`. Values shorter than six characters are not masked, matching the log redactor.
- **Reason:** Build spec 8.5. The name tells people which setting leaked without showing it.

## 2026-12-07. Secrets come from protected secret files and the host's environment

- **Decision:** Before each run, the host reads protected dotenv files, key files, credential-like JSON files and `.npmrc`, `.pypirc`, `.netrc`, `.yarnrc.yml` and `.dockercfg`, plus any protected file up to 256 KiB that holds a PEM block. It adds the host's own environment value for every name a dotenv file defines. The URL-encoded form of each value is masked too. Bare tokens count only when they are at least 16 characters and mix letters and digits, so URLs are not masked.
- **Reason:** A dotenv file often holds a placeholder that the real environment overrides, and apps print URLs with encoded secrets in them.

## 2026-12-07. A pause shows output except what could still become a secret

- **Decision:** Each stream holds back the last (longest secret − 1) characters until more output arrives. When a stream has been quiet for 50 ms, everything is shown except a trailing fragment that is the start of a longer secret, which waits for more output or the end of the run. With `coedit.redactPatterns` set, a stream also holds a partial line until the line ends or the stream goes quiet, so a pattern split over a pause can still slip through. A run's output is capped at 512 KiB per second, with a notice when some is skipped.
- **Reason:** Holding everything until the next chunk would hide prompts and the last line of a dev server, and flushing everything on a pause leaked the first half of a secret printed in two writes. A property test checks that any split and any pauses give exactly the one-shot mask.

## 2026-12-07. Commands come from the shared folder only

- **Decision:** Package scripts run with the package manager named by the lockfile. Shell and process tasks and node launch configurations are read only when the shared folder is a workspace folder, so `${workspaceFolder}` means the shared folder. A definition that needs another variable, or a working directory outside the shared folder, is left out. Settings come first, then scripts, tasks and launch configurations, up to 200.
- **Reason:** Build spec 8.5. Guests cannot be offered something the host would resolve differently.

## 2026-12-07. Everyone sees the masked output, the host included

- **Decision:** The host's own terminal shows the same masked output as guests.
- **Reason:** The host can check exactly what guests see, and the real values are already on the host's computer.

## 2026-12-07. The kept room list is overwritten, never deleted

- **Decision:** Forgetting the last kept room stores an empty list instead of deleting the secret, and forgetting checks that the room is gone.
- **Reason:** On macOS and Windows CI, a deleted list sometimes came back on a later read. Ubuntu, whose test secret storage is in memory, never failed.

## 2026-12-07. Co-author lines are opt-in (owner)

- **Decision:** `coedit.autoCoAuthors` is off by default. CoEdit still records who changed each file on the host's computer, but adds `Co-authored-by` lines only when the host runs `CoEdit: Commit with Co-authors` or turns the setting on.
- **Reason:** The owner decided that a repository owner should choose who is credited in their history. This replaces the M7 default.

## 2026-12-07. The relay runs on Render (owner)

- **Decision:** `render.yaml` deploys the relay's existing Docker image as a Render web service with `TRUST_PROXY` on and a health check on `/v1/health`. `PUBLIC_URL`, `SERVER_SECRET` and `DATABASE_URL` are set in Render's dashboard, never in the repository. Keep-alive storage uses Neon Postgres, so the service needs no disk.
- **Reason:** The owner chose Render. Free instances sleep when idle, which would drop live WebSocket sessions, so the blueprint uses a paid plan.

## 2026-12-07. Undo history lives with the open editor

- **Decision:** Each bound editor gets a `Y.UndoManager` that tracks only `LOCAL_ORIGIN`, with a 500 ms capture window. It is created when the editor is bound and dropped when the editor closes. In shared editors, Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z (Cmd on macOS) run `coedit.undo` and `coedit.redo` while `coedit.sharedEditorFocused` is set. Undo changes are sent to others like local edits and written into the editor like remote ones, and the cursor moves to the change. When there is nothing of yours to undo, the key does nothing rather than falling back to VS Code's undo. `coedit.perUserUndo` turns this off.
- **Reason:** Build spec 8.6. Keeping history only while the editor is open means changes that arrive from disk while a file is closed, such as a checkout, never land on anyone's undo stack. Falling back to native undo would undo other people's typing, which is what this milestone prevents.

## 2026-12-07. Kept rooms are listed in global state, with one secret per room

- **Decision:** The list of kept rooms and their non-secret details (server, room id, folder, file list, saved time) live in VS Code global state. The host token, invite token and room key live in one secret per room, `coedit.keptRoom.<roomId>`. Forgetting a room removes it from the list first, then deletes its secret. A room whose secret cannot be read is skipped, not dropped, and only expired or surplus rooms are pruned. The list and the secrets written in this extension host are kept in memory and read from there; storage is read only once, when the extension starts. Each window therefore sees the kept rooms that existed when it opened plus its own changes.
- **Reason:** Traced writes showed the root cause of the rooms that went missing or came back. Secret storage can return an older value of a key that was rewritten several times in quick succession, so a save after a forget read the old list and wrote the forgotten room back. A second trace showed global state doing the same: a read straight after a save returned the empty list written by the forget before it. Neither store can be trusted to read back promptly what was just written, so the extension host keeps its own copy. The keep-alive suite went from failing about half the time in isolation to passing ten runs out of ten.

## 2026-12-07. Run output keeps the order of the two streams

- **Decision:** When a command prints on one stream, anything waiting on the other stream is sent first, apart from a trailing fragment that could still turn into a secret.
- **Reason:** Each stream holds back its last few characters in case a secret is split across chunks. Without this, a line on stdout could be cut in two by a later line on stderr in the shared terminal.

## 2026-12-07. Invite links expire, can be revoked, and never lock out approved guests

- **Decision:** The relay checks an invite only for people who are not yet members of the room. Approved guests reconnect even after their link expired or was revoked, until the host removes them. The host picks how long new links last with `coedit.inviteExpiry` (1 hour, 24 hours, 7 days by default, or never), makes extra links with `CoEdit: New Invite Link…`, and revokes any of them with `CoEdit: Revoke Invite Link…`. The newest link is the one Copy Invite Link copies. When it has expired or was revoked, CoEdit offers to make a new one. A kept room remembers its links, so revocation still works after the host resumes. No new relay endpoints: the invite create and revoke routes from M2 are used.
- **Reason:** A leaked link should stop new people joining without dropping everyone already working, whose connections would otherwise fail on the next network blip. Removing a person is a separate, explicit action that bans them. Rooms are still created with the relay's 7-day default. A different setting creates a second link and revokes the first, so the wire protocol does not change.
- **Also fixed:** Keep-alive changes and deleting the room at the end of a session used the sign-in token from the start of the session, which the relay rejects after an hour. They now refresh it first, as reconnecting already did.

## 2026-12-08. Continuous follow uses awareness only

- **Decision:** `CoEdit: Follow Participant…` (also an eye button on each person in the participants view) opens whatever file the followed person is in and scrolls so their top visible line is near the top of your editor, or reveals their cursor when they share no view. The `following` field of your awareness state tells the others, and the participants view shows "you follow" and "follows you". Following stops when you type, move the cursor with the keyboard or mouse, scroll, or switch to another editor, and when the followed person leaves. Scrolls and editor switches within 600 ms of a follow step, or of a remote edit, are treated as caused by following. A status bar item shows who you follow and stops following when clicked.
- **Reason:** The awareness state already carried `visible` and `following`, so continuous follow needs no protocol change. Revealing at the top, instead of the spec's centre-if-outside-viewport, tracks small scrolls, which centring would ignore.

## 2026-12-08. Scope is picked paths plus exclusions, and can change during a session

- **Decision:** A host scope is a root folder, an optional set of picked paths (files or folders, where a folder brings everything below it) and an optional set of excluded paths. Selecting several items in the Explorer and choosing "Share with CoEdit", or running `CoEdit: Share Files and Folders…`, shares just those. While hosting, `CoEdit: Add to Shared Session` and `CoEdit: Stop Sharing with Session` (also in the Explorer menu) change the scope. Removing a path inside a picked folder or a whole-folder share excludes it; removing a picked path drops it; adding lifts exclusions. A change that would leave nothing shared is refused. The host rescans, so the manifest change reaches guests as usual, new files appear only when in scope, and guest file operations outside the scope are refused. The room meta `scopeKind` follows the scope. Kept rooms remember picked and excluded paths. Only paths inside the original root can be added.
- **Reason:** The manifest already carries every scope change to guests, so no protocol change is needed. Keeping the root fixed keeps one file watcher and one path space per room.

## 2026-12-08. Bring everyone here and comment threads use new host-mediated messages

- **Decision:** With the owner's approval, v1 gains three encrypted messages: `follow-me` (host to everyone), `comment-op` (any member to the host) and `comment-result` (host to the asker), plus a host-written `comments` map in the room document. "Bring Everyone Here" (participants view title bar, host only) sends `follow-me`, and every client that gets it from the host starts following the host until they type, click or scroll. Comments use VS Code's comments API on shared files. The host applies every operation, its own included, to an in-memory copy and writes it to the map, reverting changes made by anyone else, the same way as the run maps. Viewers can comment and reply, resolve or reopen their own threads, and delete their own comments. Thread ranges are Yjs relative positions, so they move with the code as anyone edits.
- **Reason:** The relay drops room-document edits from viewers, and the PRD requires viewers to comment, so comments go through the host as requests. A map keyed by thread id, instead of the spec's array, lets the host replace one thread at a time and revert foreign changes precisely.

## 2026-12-08. The host checks shared files on disk every two seconds as a backstop to the file watcher

- **Decision:** Every two seconds the host compares the modification time and size of each file a guest has open with the last values it saw, and handles a difference exactly like a watcher change event. A disk change whose content equals what the host last wrote or read is ignored. After the host saves a guest's edit to a rule file it asks about the rule change straight away, instead of waiting for the watcher to report its own write.
- **Reason:** VS Code can drop file watcher events while watch requests change, which happens whenever sessions start and stop. In a full integration run this left external changes and rule-file edits unnoticed in about one run in three. A missed external change, such as a `git checkout`, would leave guests editing stale text. Ignoring unchanged content also stops a late event for the host's own save from replacing text a guest typed after it.
