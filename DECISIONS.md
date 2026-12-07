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
