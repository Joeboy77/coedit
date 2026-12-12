# CoEdit

Edit code together in VS Code, live, like a shared document. Share a file, a folder or a whole project with a link, approve who joins, and see everyone's cursors as you work. Run, debug, review and even use an AI together. People without VS Code can join from a browser.

Sessions are end-to-end encrypted, no account is needed, and CoEdit is free and open source.

**[Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Joeboy.coedit)** · **[Install from Open VSX](https://open-vsx.org/extension/Joeboy/coedit)** · **[Read the full guide](packages/extension/README.md)** · [What's new](packages/extension/CHANGELOG.md)

## Quick start

1. Install CoEdit in VS Code.
2. Right-click a file or folder in the Explorer and choose **Share with CoEdit**. You see what will be shared and what stays private, and the invite link is copied for you.
3. Send the link. Your teammate opens it and chooses **Open in VS Code** or **Join in this browser instead**.
4. Choose what they can do: **Allow Editing**, **Allow Suggesting** or **Allow Viewing**. Then start typing.

## Everything you can do

Names in bold are commands, buttons or menu items. To find a command, press `Ctrl+Shift+P` (`Cmd+Shift+P` on a Mac) and type "CoEdit". Most appear once you are in a session, and some are only for the host.

| What you can do                                   | How                                                                     | Guide                                                            |
| ------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Share files, folders or a whole project           | Right-click in the Explorer and choose **Share with CoEdit**            | [Read](packages/extension/README.md#share-and-invite)            |
| Choose who joins and what they can do             | Approve each person as an editor, suggester or viewer                   | [Read](packages/extension/README.md#who-can-do-what)             |
| Keep secrets private                              | Automatic for `.env`, keys and credentials. Add more in `.coeditignore` | [Read](packages/extension/README.md#what-stays-private)          |
| Keep a room open while you are away               | **Keep This Room Alive (On/Off)**, then **Resume a Kept Room**          | [Read](packages/extension/README.md#share-and-invite)            |
| See cursors, follow people, bring everyone to you | Click the eye next to a name, or **Bring Everyone Here**                | [Read](packages/extension/README.md#edit-together)               |
| Lock the lines you are working on                 | Select them and choose **Lock Selected Lines**                          | [Read](packages/extension/README.md#edit-together)               |
| Edit and run Jupyter notebooks together           | Open a shared `.ipynb`. Guests pick **Host's kernel (CoEdit)**          | [Read](packages/extension/README.md#edit-together)               |
| Comment on code                                   | Click the **+** in the gutter                                           | [Read](packages/extension/README.md#comment-suggest-and-review)  |
| Suggest changes instead of editing                | **Allow Suggesting** or **Switch to Suggesting**                        | [Read](packages/extension/README.md#comment-suggest-and-review)  |
| Review the host's uncommitted changes             | **Review Host's Changes**                                               | [Read](packages/extension/README.md#comment-suggest-and-review)  |
| Send comments to a GitHub pull request            | **Post Comments as a Pull Request Review**                              | [Read](packages/extension/README.md#comment-suggest-and-review)  |
| Run scripts and tasks on the host                 | **Run Shared Command**                                                  | [Read](packages/extension/README.md#run-test-and-debug-together) |
| Share a terminal                                  | **Open Shared Terminal**                                                | [Read](packages/extension/README.md#run-test-and-debug-together) |
| Share a running web app                           | **Share Port**, then **Open Shared Port**                               | [Read](packages/extension/README.md#run-test-and-debug-together) |
| See test results                                  | Have your tests write a JUnit XML report                                | [Read](packages/extension/README.md#run-test-and-debug-together) |
| Debug together                                    | Start debugging, then **Allow Debugging** for someone                   | [Read](packages/extension/README.md#run-test-and-debug-together) |
| Work with an AI everyone can see                  | **Invite an AI**, or **Connect an AI with Your Own Key**                | [Read](packages/extension/README.md#work-with-an-ai)             |
| Teach a class                                     | **Turn On Classroom Mode**, then **Start an Exercise**                  | [Read](packages/extension/README.md#teach-and-interview)         |
| Interview someone                                 | **Start an Interview Timer**                                            | [Read](packages/extension/README.md#teach-and-interview)         |
| Replay a session                                  | **Session History**                                                     | [Read](packages/extension/README.md#history-summaries-and-git)   |
| Write up a session                                | **Create Session Summary**                                              | [Read](packages/extension/README.md#history-summaries-and-git)   |
| Credit everyone in Git                            | **Commit with Co-authors**                                              | [Read](packages/extension/README.md#history-summaries-and-git)   |
| Join without VS Code                              | Open the link and choose **Join in this browser instead**               | [Read](packages/extension/README.md#join-from-a-browser)         |

The [full guide](packages/extension/README.md) has the steps for each one, all the [settings](packages/extension/README.md#settings) and [help when something goes wrong](packages/extension/README.md#if-something-goes-wrong).

## How your code stays safe

- **The host stays in control.** Files, commands, debugging and Git all stay on the host's computer. Nobody joins without the host's approval, and running commands, typing in the terminal and debugging are off until the host allows them for each person.
- **The relay cannot read your code.** It only forwards encrypted messages. The key is in the part of the invite link that is never sent to the server.
- **Secret files never leave the host.** Guests see their names only, and their values are masked in shared output. Masking catches accidents, not someone determined to print a secret, so allow only people you trust to run things.
- **No telemetry.**

### What an AI is sent

No AI sees anything until the host invites one. Then requests go to the provider the host chose:

| Provider                                                       | Where requests go                                   | What it is sent                                                                                                          |
| -------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| A model from another VS Code extension, such as GitHub Copilot | That extension and its service, under its own terms | The request, the recent AI chat, the list of shared paths and the shared files the request is about, with secrets masked |
| Claude (Anthropic)                                             | `api.anthropic.com`, with your key                  | The same                                                                                                                 |
| ChatGPT (OpenAI)                                               | `api.openai.com`, with your key                     | The same                                                                                                                 |
| Gemini (Google)                                                | `generativelanguage.googleapis.com`, with your key  | The same                                                                                                                 |
| Local model server                                             | The address you entered                             | The same                                                                                                                 |

No provider is ever sent protected or ignored files, your room key or anything from a session where no AI was invited. Values from your secret files are masked first. Your own key is kept in VS Code's secret storage and sent only to its provider, and the relay never sees it.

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
