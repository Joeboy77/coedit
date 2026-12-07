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

Invite links have the form `https://<server>/j/<roomId>?i=<inviteToken>#k=<roomKey>`. The landing page opens `vscode://<publisher>.coedit/join?s=<server>&r=<roomId>&i=<inviteToken>#k=<roomKey>`.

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
| `sync-step1`, `sync-step2`, `doc-update` | encrypted, any to any | Yjs sync messages for `docId` |
| `awareness` | encrypted, any to any | y-protocols awareness update, with the room id as `docId` |

A profile is a display name and an optional verified GitHub account with login and avatar URL. The server drops `doc-update` and `sync-step2` from viewers, and clients ignore them as well.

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
