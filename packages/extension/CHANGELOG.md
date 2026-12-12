# Changelog

## 3.0.1

- **A full guide.** The extension page now explains how to use every feature step by step, who can do what, every setting and what to do when something goes wrong.
- **Explore everything else.** **CoEdit: Get Started** has a new last step that points to running, debugging, AI, teaching and session history.

## 3.0.0

- **Browser guests catch up.** With the same permissions as in VS Code, people who join from a browser can now create, rename and delete files, run the host's commands, type in the shared terminal, follow and control debugging, see test results, review the host's changes, edit and run notebooks, open images, lock lines and see the session history. They can open shared ports too, on relays that set up a separate address for them.
- **Session summaries.** When a session ends, choose **Create Summary**, or run **CoEdit: Create Session Summary** while hosting, for a Markdown document of the files changed, who changed what, open comments, accepted suggestions and AI requests. Use it as a pull request description. Secret values are masked.
- **Notebooks.** Edit Jupyter notebooks together: cells, their order and their text sync live, with everyone's cursors in cells. Guests run cells on the host's kernel by choosing **Host's kernel (CoEdit)**, if the host allowed them to run commands, and everyone sees the outputs with secrets masked.
- **Shared test results.** When the host's tests write a JUnit XML report, everyone sees how many passed and failed, and failures are marked at the failing line. Run **CoEdit: Show Shared Test Failures…** to open one. Set the report files with `coedit.testReports`, or turn this off with `coedit.shareTestResults`.
- **Classroom and interview mode.** Run **CoEdit: Turn On Classroom Mode** to offer people as viewers first and let students raise a hand. **CoEdit: Start an Exercise…** gives each student a private copy of chosen files that only they and the host see; open any copy, add notes to it and collect them all into a folder. **CoEdit: Start an Interview Timer…** shows a timer to everyone, the interviewer's notes stay on their computer, and ending the interview writes a summary. Browser guests can raise a hand and work in their copy.
- **AI participant.** Run **CoEdit: Invite an AI…** to bring any language model you have in VS Code, such as Claude, GPT or Gemini through GitHub Copilot, into the session. It appears with its own name, colour and cursor, and everyone sees that it is there. People you allow ask it from the new **AI** view or by starting a comment with `@AI`, and everyone sees the conversation. Its changes arrive as suggestions labelled with its name, or straight into the files if you let it edit directly, and count as its own in history and co-author lines (turn off with `coedit.ai.coAuthor`). It is only sent the files people ask about, never protected files, with secrets masked. Each guest can send `coedit.ai.requestsPerHour` requests an hour. The AI remembers the recent conversation, so you can follow up. It can also propose creating, renaming and deleting files, which wait until the host or an editor accepts them in the **AI** view or with **CoEdit: Review File Changes from the AI…**. Browser guests can chat with the AI and review its file changes too.
- **Bring your own AI.** Run **CoEdit: Connect an AI with Your Own Key…** to use Claude (Anthropic), ChatGPT (OpenAI), Gemini (Google) or a local model server such as Ollama or LM Studio with your own key. Keys stay in VS Code's secret storage and go only to their provider. Connected models appear in **CoEdit: Invite an AI…**.
- **AI policy for team relays.** A relay's policy file can forbid AI in every room, or allow only certain providers. The relay then drops AI requests between participants, and CoEdit will not invite a forbidden AI.
- **Debugging together.** When the host starts debugging, with any debugger VS Code supports, everyone sees in the new **Debugging** view that a session is running, where it stopped, the call stack, the variables where it stopped and the debug console. Guests see the stopped line highlighted, and following someone jumps to it. Breakpoints in shared files are shared. Right-click a participant and choose **Allow Debugging** to let them set and remove breakpoints, step, pause and continue; everyone else watches. Values that match your secrets are masked, and variables are not sent when execution stops outside the shared files.
- **Suggestion mode.** Let people propose changes instead of editing your files directly, like suggesting in a shared document. Choose **Allow Suggesting** when someone asks to join, right-click a participant and choose **Switch to Suggesting**, or turn it on for every guest with **CoEdit: Suggestion Mode for Everyone (On/Off)**. Suggestions show as struck-through text and new text in the author's colour. Accept or reject them from the hover or with **CoEdit: Review Suggestions…**, **Accept All Suggestions…** and **Reject All Suggestions…**. Accepted suggestions land exactly as suggested and credit their author. The relay treats suggesting guests as viewers, so a modified client cannot change your files. Browser guests can suggest too, and browser editors can review suggestions.
- **Better secret masking.** Multi-line secrets, such as private keys, and secrets printed inside JSON text are now masked in shared command output, the shared terminal and review diffs.

## 2.0.0

- **Join from a browser.** Invite links now offer **Join in this browser instead**, so people without VS Code can edit with you from a web page with live cursors, follow mode and comments. The session key never leaves the link, and you still approve everyone.
- **Team controls.** People who run their own relay can require GitHub or single sign-on, admit only certain GitHub organizations or email domains, set limits and keep an audit log of sign-ins and join decisions. CoEdit signs you in through your browser when a relay asks for single sign-on.
- **Restrict who can join.** Hosts run **CoEdit: Restrict Who Can Join…** to admit only certain GitHub accounts or email domains. The relay turns everyone else away before the host is asked.
- **Shared terminal.** Hosts run **CoEdit: Open Shared Terminal** to share a shell everyone can watch. Guests type into it only after the host allows them, which comes with a clear warning, and the host can take control back or close it at any time. Each line shows who typed it, secret values are masked, and people who join late see the recent output. Commands run line by line in one shell, so the working folder and variables carry over; full-screen programs are not supported.
- **Line locks.** Select lines and run **CoEdit: Lock Selected Lines…** to stop everyone else editing them for a chosen time. Everyone sees the lock as a coloured band with the owner's name. The host's copy undoes any edit inside a lock that arrives anyway, so a modified client cannot get around it. Locks follow their code as it changes, and end when their time runs out or their owner leaves. The owner or the host can end one early with **CoEdit: Release Line Lock…**.

## 1.2.0

- Guests can review the host's uncommitted changes with **CoEdit: Review Host's Changes**. The host approves each request; only shared files are included, never protected ones, and secret values are masked.
- **CoEdit: Export Comments to Markdown** writes every open comment thread, with file, lines and replies, to a new Markdown document.
- Hosts can post open comment threads as a review on the current branch's GitHub pull request with **CoEdit: Post Comments as a Pull Request Review…**. Comments on lines the pull request changes go on those lines; the rest go in the review summary.

## 1.1.0

- A Getting Started walkthrough covers sharing, inviting, joining, following and commenting. Open it any time with **CoEdit: Get Started**.
- Guests waiting for the host can cancel, and failed joins offer the next step: try again or paste a new link.
- **CoEdit: Show Invite QR Code** shows the invite link as a QR code. The Session view title has buttons to copy the link or show the code.
- **CoEdit: Report a Problem…** opens a prefilled GitHub issue with secrets removed. Turn on `coedit.offerProblemReports` to be offered it when a command fails.
- Releases are published to Open VSX as well as the Visual Studio Marketplace.

## 1.0.4

- The size above which files are shared read-only is now a setting, `coedit.maxEditableFileSizeKB` (2 MB by default).

## 1.0.3

- Guests are told right away when they are declined, removed or the session ends, even through hosting proxies that drop WebSocket close messages.
- Two windows signed in as the same person no longer keep disconnecting each other.

## 1.0.2

- A guest whose window reloads right after joining rejoins straight away instead of timing out.
- Reconnecting from a new window takes over from the old connection instead of being refused.

## 1.0.1

- Guests waiting for the host to let them in are no longer disconnected after ten seconds.
- The Shared Files view lists what is shared, with protected files marked, and opens files when clicked.
- The Session view shows the session status, the invite link, keep-alive, recording, shared ports, history and end or leave.
- Hosts can copy the invite link from the top of the Participants view or its title bar.
- Join failures say what went wrong.

## 1.0.0

First public release: live co-editing with presence and per-user undo, protected files, keep-alive rooms with reviewed merges, shared run commands with masked secrets, Git co-author credit, follow mode, comment threads, invite expiry and revocation, scope changes during a session, session history with replay and contribution stats, port sharing, low-data mode and connection quality.
