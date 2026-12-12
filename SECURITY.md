# Security policy

CoEdit is built so that people can share code without trusting the server in between. If you find a way around that, we want to hear about it.

## Supported versions

| Version         | Security fixes                          |
| --------------- | --------------------------------------- |
| 3.x             | Yes                                     |
| 2.x and earlier | No. Please update to the latest version |

The hosted relay always runs the latest code.

## Reporting a vulnerability

**Please do not report security problems in public issues, discussions or pull requests.**

Report them privately through GitHub: open the repository's **Security** tab, choose **Report a vulnerability**, and fill in the form. Only the maintainers can see the report.

Please include:

- What the problem is and what an attacker could do with it.
- Steps to reproduce it, or a proof of concept.
- The CoEdit version, VS Code version and operating system, and whether you used the hosted relay or your own.

What to expect:

- We aim to acknowledge your report within 7 days.
- We will keep you updated while we work on a fix, and tell you when it is released.
- We will credit you in the release notes, unless you would rather stay anonymous.

Please give us a reasonable time to release a fix before you talk about the problem publicly.

## What CoEdit promises

These are the guarantees we treat as security bugs if broken:

- **The relay cannot read your code.** Everything in a session is end-to-end encrypted. The key travels only in the part of the invite link after `#`, which browsers and VS Code never send to servers.
- **Protected files never leave the host's computer.** Files like `.env`, private keys, credentials, and anything in `.coeditignore` or the `coedit.protectedPatterns` setting are never sent to guests, to the relay or to anyone else.
- **Nobody joins without the host's approval.** An invite link alone is not enough.
- **Only the host runs things.** Commands, the shared terminal, debugging, notebook cells and Git run only on the host's computer, and only for guests the host allows.
- **Secret values are masked** in shared command output, the shared terminal, debugging values and output, notebook outputs, test results, review diffs, session summaries and problem reports, and in everything sent to an AI.
- **An AI sees only what it is asked about.** It is never sent protected or ignored files, its file changes always wait for a person, and your provider key stays in VS Code's secret storage and goes only to that provider.
- **A shared web app cannot reach your session.** In the browser it runs on a separate address from the CoEdit page.
- **Every network message is validated** before it is used.

## In scope

- Reading session content without the room key, or getting the key from the relay or its logs.
- Getting the contents or paths of protected files from a host.
- Joining a room, or keeping access after removal, without the host's approval.
- Running commands or notebook cells, typing into the shared terminal, controlling debugging, asking the AI or editing locked lines without permission.
- Getting secret values past masking, for example through the AI, debugging, notebooks or test results.
- A shared web app opened in the browser reading the CoEdit page, another session or the room key.
- Bypassing sign-in rules, room restrictions or the audit log on a relay with a policy file.
- Cross-site scripting or other attacks on the browser client or the relay's pages.
- Crashing or taking over the relay with crafted messages.

## Out of scope

- A host who chooses to share a file, grant a permission or let someone in.
- Anyone who already has the invite link and is approved by the host.
- Denial of service through sheer traffic volume on the free hosted relay.
- Problems in VS Code, Node.js or browsers themselves. Please report those to their projects.
- Missing security headers or best practices with no working attack.

## Running your own relay

If you host a relay, keep it updated, set a strong `SERVER_SECRET`, serve it over HTTPS, and keep your policy file, audit export token and database credentials private.
