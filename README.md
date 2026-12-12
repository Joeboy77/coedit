# CoEdit

Real-time collaborative editing for VS Code. Share a file, a folder or a whole workspace with a link, approve who joins, and edit the same code together with everyone's cursors visible.

CoEdit is in beta.

## How it works

1. Share a file or folder with "Share with CoEdit". CoEdit shows what will be shared and what stays private, then copies an invite link.
2. Your teammate opens the link and VS Code asks you to let them in, as an editor or a viewer.
3. They get your files in their Explorer. Everything is end-to-end encrypted. The relay only forwards ciphertext, and the key never leaves the link.

Secrets stay on your computer. `.env` files, keys and credentials, anything in `.coeditignore` and the `coedit.protectedPatterns` setting appear to guests by name only, and files ignored by `.gitignore` are not shown at all.

No account is needed. You can link GitHub to show a verified badge.

To share only some files, select them in the Explorer and choose "Share with CoEdit". While hosting, right-click a file or folder and choose "Add to Shared Session" or "Stop Sharing with Session".

Click the eye next to someone in the CoEdit participants view to follow them: your editor shows the file and lines they are looking at until you type, click or scroll. The host can click "Bring Everyone Here" to have everyone follow them.

Comment on any line or selection of a shared file with the + in the editor gutter. Everyone in the session sees the thread, viewers included, and it stays attached to its code as people edit. Reply, resolve and reopen threads in place.

The Explorer marks files other people have open with their initial, text someone just typed is tinted in their colour for a moment, and the participants view shows everyone's connection. On a slow or metered connection, turn on `coedit.lowDataMode`.

To show guests a web app you are running, use `CoEdit: Share Port…` and enter its port. Guests get it at the same `localhost` address on their own computer, tunnelled through the relay end-to-end encrypted.

Sessions you host are recorded on your computer so you can replay them with `CoEdit: Session History`: a timeline for each file, text coloured by who wrote it, and a summary of what each person added and removed. Everyone in the session sees a recording indicator. Guests can ask to see the history, and you decide each time. Turn recording off with `coedit.recordHistory` or `CoEdit: Record Session History (On/Off)`, and remove it with `CoEdit: Delete Session History…`.

Suggestion mode lets people propose changes without editing your files. When someone asks to join, choose **Allow Suggesting**, right-click a participant and choose **Switch to Suggesting**, or turn it on for every guest with `CoEdit: Suggestion Mode for Everyone (On/Off)`. A suggesting guest types as usual, but their changes stay in their own editor and reach you as suggestions: struck-through text and their new text in their colour. Hover a suggestion to accept or reject it, or use `CoEdit: Review Suggestions…`, `CoEdit: Accept All Suggestions…` and `CoEdit: Reject All Suggestions…`. You and editors decide, and the author can withdraw their own. An accepted suggestion lands exactly as suggested, counts as the author's change in history and co-author credit, and cannot be applied if someone has changed that code since. The relay treats suggesting guests as viewers, so a modified client cannot change your files directly. Suggesting guests cannot create, rename or delete files.

Debugging is shared too. Start debugging as usual, with any debugger VS Code supports, and everyone sees in the **Debugging** view that a session is running, where it stopped, the call stack, the variables where it stopped and the debug console. Guests see the line where execution stopped highlighted, and if they are following someone their editor jumps to it. Breakpoints in shared files show for everyone. Right-click a participant and choose **Allow Debugging** to let them add and remove breakpoints, step, pause and continue from the Debugging view or with their usual breakpoint controls. Everyone else watches. The program runs only on your computer. Values that match secrets in your protected files are masked in variables and console output, and when execution stops outside the shared files the variables are not sent at all.

You can invite an AI into a session. As the host, run `CoEdit: Invite an AI…` and pick any language model you already have in VS Code, for example Claude, GPT or Gemini through GitHub Copilot. It joins as a participant with its own name, colour and cursor, and everyone sees a notice and a status bar item while it is there. People you allow, by default editors and people suggesting, ask it from the **AI** view or by starting a comment with `@AI`; everyone sees the question and the answer. Its changes arrive as suggestions labelled with its name, so nothing changes until someone accepts them, unless you choose `CoEdit: Let the AI Edit Directly (On/Off)`. Accepted changes count as the AI's in history and get their own co-author line, which you can turn off with `coedit.ai.coAuthor`. To answer, the model is sent the request, the list of shared paths, and the contents of the file the asker is in and of shared files the request names. Protected and ignored files are never sent, and secret values are masked before anything leaves your computer. Requests run through your own access to the model, run one at a time, and each guest is limited to `coedit.ai.requestsPerHour` requests an hour. The AI also sees the last few messages of the chat, so people can follow up on earlier answers. It can propose creating, renaming and deleting files; these always wait until you or an editor accepts them in the **AI** view or with `CoEdit: Review File Changes from the AI…`, and it can never touch protected files or files outside what you share. Browser guests can chat with the AI and review its file changes too. Remove the AI at any time with `CoEdit: Remove the AI`.

You can also connect an AI with your own key instead of a model from another extension. Run `CoEdit: Connect an AI with Your Own Key…` and choose Claude (Anthropic), ChatGPT (OpenAI), Gemini (Google) or a local model server with an OpenAI-compatible address, such as Ollama or LM Studio. CoEdit checks the key by asking the provider for its model list, and those models then appear in `CoEdit: Invite an AI…`. Keys are kept only in VS Code's secret storage on your computer, are never shown in logs or problem reports, and are sent only to the provider they belong to. A local address must use https, or http on this computer only. `CoEdit: Disconnect an AI and Forget Its Key…` removes a key.

Which provider sees what:

| Provider                                                       | Where requests go                                   | What it is sent                                                                                                          |
| -------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| A model from another VS Code extension, such as GitHub Copilot | That extension and its service, under its own terms | The request, the recent AI chat, the list of shared paths and the shared files the request is about, with secrets masked |
| Claude (Anthropic)                                             | `api.anthropic.com`, with your key                  | The same                                                                                                                 |
| ChatGPT (OpenAI)                                               | `api.openai.com`, with your key                     | The same                                                                                                                 |
| Gemini (Google)                                                | `generativelanguage.googleapis.com`, with your key  | The same                                                                                                                 |
| Local model server                                             | The address you entered                             | The same                                                                                                                 |

No provider is ever sent protected or ignored files, secret values, your room key or anything from a session where no AI was invited. The relay never sees your key or the requests, and CoEdit does not call any provider until you connect it.

Jupyter notebooks (`.ipynb`) are edited together too. Cells, their order and their text sync live, and you see everyone's cursors inside cells. Only the host runs code: guests choose **Host's kernel (CoEdit)** and their runs go to the host's own kernel, if the host allowed them to run commands. Everyone sees the outputs, with secret values masked. Browser guests edit and run cells too; they see text outputs, and images only in VS Code.

Test results are shared as well. While you host, CoEdit reads the JUnit XML reports your tests write, however you run them (the testing view, a terminal or a task). Most runners can write one, for example `pytest --junitxml=junit.xml`, or Vitest or Jest with a JUnit reporter. Everyone sees a pass and fail count in the status bar, and failures are marked at the failing line in the shared files. Use `CoEdit: Show Shared Test Failures…` to jump to one. Test names and messages are shared with secret values masked. Change which files are read with `coedit.testReports`, or turn this off with `coedit.shareTestResults`.

For teaching, run `CoEdit: Turn On Classroom Mode`. People who ask to join are offered as viewers first, students raise a hand with `CoEdit: Raise or Lower My Hand` (the host sees a count in the status bar and a ✋ in the participants view), and the usual follow and "Bring Everyone Here" let you watch a student or show everyone your screen. `CoEdit: Start an Exercise…` hands out chosen files: each student gets a private copy that only they and you receive, so students never see each other's work. Open any copy with `CoEdit: Open an Exercise Copy…`, leave notes on its lines, and `CoEdit: Collect Exercise Copies…` writes every copy into a folder you choose, one subfolder per student. Students who join late get their copy when they arrive. Browser guests can raise a hand and work in their copy too.

For interviews, `CoEdit: Start an Interview Timer…` shows a timer to everyone. `CoEdit: Open Private Interview Notes` opens notes that stay on your computer and are never sent to anyone, and `CoEdit: End the Interview and Write a Summary` writes a summary of who took part, how long it ran, which files each person changed and your notes.

When a session ends, choose **Create Summary** in the notification, or run `CoEdit: Create Session Summary` at any time while hosting. It opens a Markdown document with the files changed, with lines added and removed and who changed each one, open comments, accepted suggestions and requests to the AI, ready to paste into a pull request description. Secret values are masked, and the summary stays on your computer until you share it.

Invite links last 7 days by default. Change that with `coedit.inviteExpiry` (1 hour, 24 hours, 7 days or never), make a fresh link with `CoEdit: New Invite Link…`, and stop links working with `CoEdit: Revoke Invite Link…`. Revoking a link keeps out people who have not joined yet. People you already let in stay until you remove them.

## Running a relay

CoEdit uses the public relay at `https://coedit-relay.onrender.com` unless you set `coedit.serverUrl`. It runs on Render's free plan for now, so it can take up to a minute to wake after a quiet spell. To run your own:

```sh
pnpm build
PUBLIC_URL=https://relay.example.com node packages/server/dist/main.cjs
```

Settings are environment variables: `PORT`, `PUBLIC_URL`, `MAX_PARTICIPANTS`, `MAX_MESSAGE_BYTES`, `MAX_ROOMS`, `HOST_GRACE_SECONDS`, `TRUST_PROXY`, `CLIENT_IP_HEADER`, `TRUSTED_PROXY_HOPS`, `SERVER_SECRET`, `EXTENSION_ID`, `DATABASE_URL`, `DB_PATH`, `ROOM_RETENTION_DAYS`, `KEEP_ALIVE_MAX_ROOM_MB`, `POLICY_FILE`, `SSO_CLIENT_SECRET`, `AUDIT_EXPORT_TOKEN`, `WEB_CLIENT_DIR` and `PORTS_ORIGIN`. `packages/server/.env.example` lists them with placeholder values.

To host on Render, create a Blueprint from this repository. `render.yaml` builds the relay's Docker image and checks `/v1/health`. In the dashboard, set `PUBLIC_URL` to the service's `https://….onrender.com` address, `SERVER_SECRET` to the output of `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`, and `DATABASE_URL` to your Postgres connection string. Behind a proxy, set `TRUST_PROXY=true` and either `CLIENT_IP_HEADER` to the header your platform sets with the client's address (`cf-connecting-ip` on Render and other Cloudflare-fronted hosts, `fly-client-ip` on Fly.io) or `TRUSTED_PROXY_HOPS` to the number of proxies that append to `X-Forwarded-For`. The relay never trusts the first `X-Forwarded-For` entry, which clients can forge. The blueprint uses Render's free plan. A free instance sleeps after 15 minutes without traffic and takes up to a minute to wake, and it restarts now and then, so open sessions reconnect and rooms that are not kept alive in Postgres end. Switch `plan` to `starter` for a relay that stays up.

Keep-alive rooms store encrypted state. When `DATABASE_URL` is set to a `postgres://` or `postgresql://` URL, such as a Neon connection string, the relay uses Postgres. Otherwise it uses the SQLite file at `DB_PATH`, built into Node 22. Set `DATABASE_URL` in your platform's secret settings, never in a committed file. The relay only ever stores ciphertext.

### Joining from a browser

Guests without VS Code can open the invite link and choose **Join in this browser instead**. The relay serves a small static page at `/w/<room>` that runs the same encryption as the extension: the session key stays in the link fragment and in the page's memory and is never sent to the server. Browser guests ask to join like anyone else, then see the shared files, live cursors, people, follow mode, comments and suggestions, and edit with syntax highlighting. A browser guest in suggestion mode suggests changes by typing, and a browser editor can accept or reject other people's suggestions. Protected files never leave the host, and binary files, files over the size limit and viewer access are read-only, as in VS Code. Images open in the page, and other binary files can be downloaded.

With the same permissions as in VS Code, browser guests can also create, rename and delete files, run the host's commands, type in the shared terminal, follow and control debugging, see test results, review the host's changes, edit and run notebooks, lock lines, see the session history, chat with the AI and open shared ports. They cannot open files while the host is away. Set `WEB_CLIENT_DIR` to serve the page from somewhere other than the `web` folder next to the relay bundle.

### Shared ports in the browser

A shared web app runs its own code, so a browser guest must never load it from the relay's address, where it could reach the CoEdit page. To let browser guests open shared ports, serve the static files in `packages/web/dist/ports` from a second origin, for example `https://ports.example.com`, and set `PORTS_ORIGIN` on the relay to that address. Any static host works; the files must be at the root of that origin, over https. Nothing else may be hosted there. Until you set it, browser guests see the list of shared ports but cannot open them, and VS Code guests are not affected.

The app's traffic goes through the same encrypted tunnel as in VS Code. Some things do not work in the browser: WebSockets, hot reload, responses that stream for a long time, and sign-ins that depend on cookies. Two shared apps open at the same time can read each other's browser storage. Use VS Code for those apps.

### Team policy

A relay is open to anyone by default. To limit who can use your own relay, write a JSON policy file and point `POLICY_FILE` at it. The relay refuses to start if the file does not parse.

```json
{
  "signIn": "sso",
  "createRooms": "sso",
  "allowedGitHubOrgs": ["acme"],
  "allowedEmailDomains": ["acme.com"],
  "maxParticipants": 20,
  "keepAlive": true,
  "retentionDays": 14,
  "sso": { "issuer": "https://login.acme.com", "clientId": "coedit", "name": "Acme SSO" },
  "audit": { "path": "./data/audit.jsonl", "retentionDays": 90 },
  "ai": { "mode": "allow", "providers": ["anthropic", "local"] }
}
```

- `signIn` is `open`, `github` or `sso`. With `github`, people need a linked GitHub account. With `sso`, CoEdit opens their browser to sign in with your identity provider.
- `createRooms` (`anyone`, `github` or `sso`) sets the same requirement for hosting only.
- `allowedGitHubOrgs` and `allowedEmailDomains` admit only members of those organizations or people with a verified email at those domains.
- `maxParticipants`, `keepAlive` and `retentionDays` override the matching environment settings.
- `ai.mode` is `allow` (the default) or `forbid`. With `forbid`, hosts cannot invite an AI into any room on the relay, and the relay drops every AI request and answer between participants. `ai.providers` limits which AI can be invited when it is allowed: any of `vscode` (models from other VS Code extensions, such as GitHub Copilot), `anthropic`, `openai`, `google` and `local`. Leave it out or empty to allow them all. Extensions older than 3.0.0 do not read this section, so on a relay that forbids AI they can still invite one, but guests cannot ask it anything.

For single sign-on, register the relay as a confidential OpenID Connect client with the redirect URI `PUBLIC_URL/v1/sso/callback`, and set its secret in `SSO_CLIENT_SECRET`. CoEdit uses the authorization code flow with PKCE. Sign-in lasts 12 hours on each computer.

Hosts can also limit a single room with `CoEdit: Restrict Who Can Join…`. It takes a list of GitHub accounts and email domains. The relay turns away anyone else before the host is asked, so guests need a linked GitHub account or your single sign-on.

With an `audit` section, the relay writes one JSON line per sign-in, room and join decision. Each line has the time, event, room ID, user ID and the GitHub account or single sign-on subject involved, never names, file names or content. Set `AUDIT_EXPORT_TOKEN` to a random value of at least 32 characters to download the log:

```sh
curl -H "Authorization: Bearer $AUDIT_EXPORT_TOKEN" "https://relay.example.com/v1/audit?since=2026-12-01"
```

To keep a room running while you are away, run `CoEdit: Keep This Room Alive (On/Off)` while hosting, or set `coedit.keepAliveDefault`. Guests keep editing the files they already have open or that the server stored. When you come back, CoEdit offers to resume, shows what changed with per-file diffs, and writes to your disk only after you approve. `CoEdit: End Session` then asks whether to leave the room running or end it and delete what the server stored.

Ctrl+Z in a shared file undoes only your own changes, never someone else's typing. Set `coedit.perUserUndo` to false to use VS Code's normal undo instead.

Guests can run your app without seeing your secrets. CoEdit offers your `package.json` scripts, tasks, node launch configurations and the `coedit.runCommands` setting. Allow someone to run commands from their menu in the participants list, and they can use `CoEdit: Run Shared Command…`. It runs on your computer with your environment, you confirm the first run of each command, and everyone watches the output in a terminal. Values from your protected files are masked as `••••[NAME]`. Add regular expressions to mask with `coedit.redactPatterns`. Masking catches accidents, not someone determined to print a secret, so allow only people you trust.

When you host a Git repository, CoEdit remembers who changed each file on your computer, but it never adds anyone to your commits unless you ask. Run `CoEdit: Commit with Co-authors` to add a `Co-authored-by` line for every collaborator who changed the staged files, or turn on `coedit.autoCoAuthors` to have the lines added as you stage. Delete any line you do not want. Guests choose the email used for credit with `CoEdit: Edit Profile`. Without one, CoEdit uses their public GitHub email or their GitHub noreply address.

## Development

Requires Node 22 and pnpm 9.

```sh
pnpm install
pnpm check
pnpm test:extension
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. To report a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Licence

MIT
