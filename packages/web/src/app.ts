import {
  stoppedFrame,
  toAbsoluteIndex,
  toRelativePosition,
  type CommentOutcome,
  copyText,
  interviewTimerText,
  type AiOutcome,
  type InterviewState,
  type SuggestionOutcome,
} from '@coedit/core';
import type { ViewUpdate } from '@codemirror/view';
import type { PresenceState } from '@coedit/core';
import type * as Y from 'yjs';
import { browserFetch, browserSocket } from './browserNet.js';
import { DISPLAY_NAME_ITEM, loadDeviceKeys } from './deviceKeys.js';
import { button, clear, el } from './dom.js';
import { createEditor, type EditorHandle } from './editor.js';
import { buildTree, openability, type TreeNode } from './fileTree.js';
import { binaryView } from './binaryView.js';
import { FileActions } from './fileActions.js';
import { NotebookView } from './notebookView.js';
import { portsOriginFrom } from './ports/bridgeProtocol.js';
import { ChangesPanel } from './tools/changesPanel.js';
import { DebugPanel } from './tools/debugPanel.js';
import { HistoryPanel } from './tools/historyPanel.js';
import { LocksPanel } from './tools/locksPanel.js';
import { PortsPanel } from './tools/portsPanel.js';
import { RunPanel } from './tools/runPanel.js';
import { TerminalPanel } from './tools/terminalPanel.js';
import { TestsPanel } from './tools/testsPanel.js';
import { fileErrorText } from './tools/toolText.js';
import type { ToolContext, ToolPanel } from './tools/toolPanel.js';
import {
  aiBannerText,
  aiErrorText,
  aiFileViews,
  clockTime,
  commentErrorText,
  describeChange,
  lineAt,
  lockBands,
  ownSuggestionMarks,
  remoteMarks,
  suggestionErrorText,
  suggestionMarks,
  suggestionsForFile,
  threadsForFile,
} from './viewModel.js';
import { HostRequestError, WebGuest } from './webGuest.js';
import type { WebInvite } from './webInvite.js';

export const CLIENT_VERSION = 'web-1';

function styleNonce(): string | null {
  const content = document
    .querySelector('meta[name="coedit-style-nonce"]')
    ?.getAttribute('content');
  return content === undefined || content === null || !/^[A-Za-z0-9+/=]{16,}$/.test(content)
    ? null
    : content;
}
const PRESENCE_DELAY_MS = 60;

function portsOrigin(): string | null {
  return portsOriginFrom(
    document.querySelector('meta[name="coedit-ports-origin"]')?.getAttribute('content'),
  );
}

interface OpenNotebook {
  readonly fileId: string;
  readonly path: string;
  readonly doc: Y.Doc;
  readonly view: NotebookView;
  active: Y.Text | null;
  activeEditor: EditorHandle | null;
}

interface OpenFile {
  readonly fileId: string;
  readonly path: string;
  readonly editor: EditorHandle;
  readonly live: Y.Text;
}

export class WebApp {
  private guest: WebGuest | null = null;
  private open: OpenFile | null = null;
  private notebook: OpenNotebook | null = null;
  private binaryId: string | null = null;
  private fileActions: FileActions | null = null;
  private panels: ToolPanel[] = [];
  private activeTool = 'run';
  private readonly toolTabs = el('nav', { className: 'tool-tabs' });
  private readonly toolBody = el('div', { className: 'tool-body' });
  private readonly tools = el('section', { className: 'tools' }, this.toolTabs, this.toolBody);
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly collapsed = new Set<string>();
  private readonly status = el('span', { className: 'status' });
  private readonly files = el('nav', { className: 'files' });
  private readonly people = el('ul', { className: 'people' });
  private readonly editorHost = el('div', { className: 'editor' });
  private readonly fileTitle = el('div', { className: 'file-title' });
  private readonly notice = el('div', { className: 'notice' });
  private readonly commentInput = el('textarea', { className: 'comment-input' });
  private readonly commentError = el('p', { className: 'error' });
  private readonly commentForm = el('div', { className: 'new-comment' });
  private readonly threadList = el('div', { className: 'threads' });
  private readonly comments = el(
    'section',
    { className: 'comments' },
    el('h2', { text: 'Comments' }),
    this.commentForm,
    this.commentError,
    this.threadList,
  );
  private renderedThreads = '';
  private renderedSuggestions = '';
  private readonly suggestionError = el('p', { className: 'error' });
  private readonly suggestionList = el('div', { className: 'suggestion-list' });
  private readonly suggestionsPanel = el(
    'section',
    { className: 'suggestions' },
    el('h2', { text: 'Suggestions' }),
    this.suggestionError,
    this.suggestionList,
  );

  private renderedAi = '';
  private renderedClass = '';
  private copyEditor: EditorHandle | null = null;
  private timerTick: ReturnType<typeof setInterval> | null = null;
  private readonly classPanel = el('section', { className: 'classroom' });
  private readonly timerLabel = el('span', { className: 'timer' });
  private readonly aiBanner = el('p', { className: 'ai-banner' });
  private readonly aiMessages = el('div', { className: 'ai-messages' });
  private readonly aiFiles = el('div', { className: 'ai-files' });
  private readonly aiInput = el('textarea', { className: 'comment-input' });
  private readonly aiError = el('p', { className: 'error' });
  private readonly aiComposer = el('div', { className: 'new-comment' });
  private readonly aiPanel = el(
    'section',
    { className: 'ai' },
    el('h2', { text: 'AI' }),
    this.aiBanner,
    this.aiMessages,
    this.aiFiles,
    this.aiComposer,
    this.aiError,
  );

  constructor(
    private readonly root: HTMLElement,
    private readonly invite: WebInvite,
  ) {
    this.commentInput.placeholder = 'Comment on the selected lines';
    this.commentInput.maxLength = 10_000;
    this.commentForm.append(
      this.commentInput,
      button(
        'Comment',
        () => {
          this.addComment();
        },
        'button primary',
      ),
    );
    this.aiInput.placeholder =
      'Ask the AI. It sees the file you have open and any shared file you name.';
    this.aiInput.maxLength = 4_000;
    this.aiInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        this.askAi();
      }
    });
    this.aiComposer.append(
      this.aiInput,
      button(
        'Ask',
        () => {
          this.askAi();
        },
        'button primary',
      ),
    );
  }

  showJoin(message: string | null = null): void {
    const name = el('input', { className: 'name' });
    name.maxLength = 64;
    name.autocomplete = 'name';
    name.placeholder = 'Your name';
    name.value = localStorage.getItem(DISPLAY_NAME_ITEM) ?? '';
    const error = el('p', { className: 'error', text: message ?? '' });
    const join = (): void => {
      const value = name.value.trim();
      if (value.length === 0) {
        error.textContent = 'Enter the name others will see.';
        return;
      }
      localStorage.setItem(DISPLAY_NAME_ITEM, value);
      void this.join(value);
    };
    name.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        join();
      }
    });
    const form = el(
      'main',
      { className: 'join' },
      el('h1', { text: 'Join a CoEdit session' }),
      el('p', {
        text: 'Edit with the host and everyone else in this session, right in your browser.',
      }),
      el('label', { text: 'Your name' }, name),
      button('Ask to join', join, 'button primary'),
      error,
      el('p', {
        className: 'note',
        text: 'The session key stays in this page. It is never sent to the server. The host approves everyone who joins.',
      }),
    );
    this.root.replaceChildren(form);
    name.focus();
  }

  private async join(name: string): Promise<void> {
    this.root.replaceChildren(
      el('main', { className: 'join' }, el('h1', { text: 'Connecting…' }), this.status),
    );
    this.status.textContent = 'Signing in to the CoEdit server…';
    try {
      const guest = await WebGuest.join({
        invite: this.invite,
        name,
        keys: loadDeviceKeys(localStorage),
        fetch: browserFetch,
        connect: browserSocket,
        clientVersion: CLIENT_VERSION,
        onWaitingForHost: () => {
          this.status.textContent = 'Waiting for the host to let you in…';
        },
      });
      this.start(guest);
    } catch (error) {
      this.showJoin(error instanceof Error ? error.message : 'Could not join this session.');
    }
  }

  private start(guest: WebGuest): void {
    this.guest = guest;
    const header = el(
      'header',
      {},
      el('strong', { text: 'CoEdit' }),
      el('span', { className: 'session', text: `${guest.hostName}'s session` }),
      this.timerLabel,
      this.status,
      button('Leave', () => {
        guest.leave();
      }),
    );
    const fileActions = new FileActions(guest);
    this.fileActions = fileActions;
    const sidebar = el(
      'aside',
      { className: 'sidebar' },
      el('h2', { text: 'People' }),
      this.people,
      this.classPanel,
      el('h2', { text: 'Files' }),
      fileActions.element,
      this.files,
    );
    const main = el(
      'section',
      { className: 'main' },
      this.fileTitle,
      this.notice,
      this.editorHost,
      this.tools,
    );
    this.startTools(guest);
    this.comments.prepend(this.aiPanel, this.suggestionsPanel);
    this.root.replaceChildren(
      el(
        'div',
        { className: 'app' },
        header,
        el('div', { className: 'body' }, sidebar, main, this.comments),
      ),
    );
    guest.onFilesChanged.on(() => {
      this.renderFiles();
      this.refreshOpen();
    });
    guest.onPeopleChanged.on(() => {
      this.renderPeople();
      this.renderRemote();
      this.renderStatus();
    });
    guest.onLocksChanged.on(() => {
      this.renderLocks();
    });
    guest.onRoleChanged.on(() => {
      this.renderStatus();
      this.renderFiles();
      this.renderTools();
      this.fileActions?.render();
      this.refreshReadOnly();
    });
    guest.comments.onDidChange.on(() => {
      this.renderComments();
    });
    guest.onSuggestionsChanged.on(() => {
      this.renderSuggestions();
    });
    guest.onAiChanged.on(() => {
      this.renderAi();
    });
    guest.onClassroomChanged.on(() => {
      this.renderClassroom();
    });
    guest.onSuggestingChanged.on(() => {
      this.renderStatus();
      this.renderFiles();
      void this.reopen();
    });
    guest.onFollowedTo.on((state) => {
      void this.followTo(state);
    });
    guest.onEnded.on((message) => {
      this.end(message);
    });
    this.renderStatus();
    this.renderPeople();
    this.renderFiles();
    this.renderComments();
    this.renderSuggestions();
    this.renderAi();
    this.renderClassroom();
    this.renderTools();
    this.showNotice('Choose a file to open it.');
  }

  private startTools(guest: WebGuest): void {
    const context: ToolContext = {
      guest,
      styleNonce: styleNonce(),
      portsOrigin: portsOrigin(),
      openAt: (fileId, line) => {
        void this.openAt(fileId, line);
      },
      nameOf: (userId) =>
        userId === null
          ? null
          : userId === guest.userId
            ? 'you'
            : (guest.client.profileOf(userId)?.name ?? null),
      openFileId: () => this.open?.fileId ?? null,
      cursorLine: () => {
        const open = this.open;
        if (open === null) {
          return null;
        }
        const { state } = open.editor.view;
        return state.doc.lineAt(state.selection.main.head).number;
      },
      selectedLines: () => {
        const open = this.open;
        if (open === null || guest.suggesting) {
          return null;
        }
        const { doc, selection } = open.editor.view.state;
        return {
          fileId: open.fileId,
          text: open.live,
          from: doc.lineAt(selection.main.from).from,
          to: doc.lineAt(selection.main.to).to,
        };
      },
    };
    const marks = (): void => {
      this.renderMarks();
      this.renderTools();
    };
    this.panels = [
      new RunPanel(context),
      new TerminalPanel(context),
      new DebugPanel(context, marks),
      new TestsPanel(context, marks),
      new PortsPanel(context),
      new ChangesPanel(context),
      new LocksPanel(context),
      new HistoryPanel(context),
    ];
    const refresh = (): void => {
      this.renderTools();
    };
    guest.runner.onChange.on(refresh);
    guest.terminal.onDidChange.on(refresh);
    guest.ports.onDidChange.on(refresh);
    guest.lockService.onDidChange.on(refresh);
  }

  private renderTools(): void {
    const active = this.panels.find((panel) => panel.id === this.activeTool) ?? this.panels[0];
    this.toolTabs.replaceChildren(
      ...this.panels.map((panel) => {
        const badge = panel.badge();
        const tab = button(
          badge === null ? panel.label : `${panel.label} ${badge}`,
          () => {
            this.activeTool = panel.id;
            this.renderTools();
          },
          `tool-tab${panel === active ? ' current' : ''}`,
        );
        tab.setAttribute('aria-pressed', String(panel === active));
        return tab;
      }),
    );
    if (active !== undefined) {
      active.render();
      if (this.toolBody.firstElementChild !== active.element) {
        this.toolBody.replaceChildren(active.element);
      }
    }
  }

  private async openAt(fileId: string, line: number | null): Promise<void> {
    this.guest?.follow(null);
    await this.openFile(fileId);
    if (line !== null && this.open?.fileId === fileId) {
      this.open.editor.revealLine(line);
    }
  }

  private renderMarks(): void {
    const { guest, open } = this;
    if (guest === null || open === null) {
      return;
    }
    const failures = (guest.tests.results()?.failures ?? []).filter(
      (failure) => failure.fileId === open.fileId && failure.line !== null,
    );
    open.editor.setLineMarks(
      'failure',
      failures.map((failure) => ({
        line: (failure.line ?? 0) + 1,
        title: `${failure.name}: ${failure.message.split('\n')[0] ?? ''}`,
      })),
    );
    open.editor.setLineMarks(
      'breakpoint',
      guest.debug
        .breakpoints()
        .filter((breakpoint) => breakpoint.fileId === open.fileId)
        .map((breakpoint) => ({ line: breakpoint.line, title: 'Breakpoint' })),
    );
    const frame = stoppedFrame(guest.debug.state());
    open.editor.setLineMarks(
      'paused',
      frame?.fileId === open.fileId ? [{ line: frame.line, title: 'Paused here' }] : [],
    );
  }

  private async reopen(): Promise<void> {
    const fileId = this.open?.fileId ?? null;
    this.closeEditor();
    if (fileId !== null) {
      await this.openFile(fileId);
    } else {
      this.renderSuggestions();
    }
  }

  private toEditor(offset: number): number {
    const { guest, open } = this;
    return open === null ? offset : (guest?.draftOf(open.fileId)?.toDraft(offset) ?? offset);
  }

  private toLive(offset: number): number {
    const { guest, open } = this;
    return open === null ? offset : (guest?.draftOf(open.fileId)?.toLive(offset) ?? offset);
  }

  private renderStatus(): void {
    const guest = this.guest;
    if (guest === null) {
      return;
    }
    const role = guest.suggesting ? 'suggesting' : guest.canEdit ? 'editor' : 'viewer';
    const link = !guest.client.isOpen
      ? 'reconnecting…'
      : guest.hostPresent
        ? 'connected'
        : 'host away';
    this.status.textContent = `${role} · ${link}`;
  }

  private renderPeople(): void {
    const guest = this.guest;
    if (guest === null) {
      return;
    }
    const files = guest.files();
    clear(this.people);
    for (const person of guest.people()) {
      const where = person.fileId === null ? null : (files.get(person.fileId)?.path ?? null);
      const following = guest.following === person.userId;
      const item = el(
        'li',
        { className: following ? 'following' : '' },
        el('span', { className: `dot coedit-bg-${String(person.color)}` }),
        el('span', {
          className: 'person',
          text: person.isYou ? `${person.name} (you)` : person.name,
        }),
        person.role === 'host' && el('span', { className: 'badge', text: 'host' }),
        person.handRaised && el('span', { className: 'badge hand', text: '✋' }),
      );
      if (!person.isYou) {
        item.append(
          button(
            following ? 'Stop following' : 'Follow',
            () => {
              guest.follow(following ? null : person.userId);
            },
            'link',
          ),
        );
      }
      if (where !== null) {
        item.append(el('span', { className: 'where', text: where }));
      }
      this.people.append(item);
    }
  }

  private renderFiles(): void {
    const guest = this.guest;
    if (guest === null) {
      return;
    }
    clear(this.files);
    const tree = buildTree(guest.files());
    if (tree.length === 0) {
      this.files.append(el('p', { className: 'note', text: 'Nothing is shared yet.' }));
      return;
    }
    this.files.append(this.treeList(tree));
  }

  private treeList(nodes: readonly TreeNode[]): HTMLUListElement {
    const guest = this.guest;
    const list = el('ul', { className: 'tree' });
    for (const node of nodes) {
      if (node.fileId === null || node.entry === null) {
        const open = !this.collapsed.has(node.path);
        const toggle = button(
          `${open ? '▾' : '▸'} ${node.name}`,
          () => {
            this.fileActions?.select({ path: node.path, isFolder: true });
            if (open) {
              this.collapsed.add(node.path);
            } else {
              this.collapsed.delete(node.path);
            }
            this.renderFiles();
          },
          'tree-dir',
        );
        list.append(
          el('li', {}, toggle, open && node.children.length > 0 && this.treeList(node.children)),
        );
        continue;
      }
      const kind = openability(node.entry, guest?.canEdit ?? false);
      const fileId = node.fileId;
      const label =
        kind === 'protected'
          ? `${node.name} 🔒`
          : kind === 'binary'
            ? `${node.name} (binary)`
            : kind === 'notebook'
              ? `${node.name} (notebook)`
              : node.name;
      const item = button(
        label,
        () => {
          guest?.follow(null);
          this.fileActions?.select({ path: node.path, isFolder: false });
          void this.openFile(fileId);
        },
        `tree-file file-${kind}${[this.open?.fileId, this.notebook?.fileId, this.binaryId].includes(fileId) ? ' current' : ''}`,
      );
      if (kind === 'protected') {
        item.title = 'Protected files never leave the host.';
      }
      list.append(el('li', {}, item));
    }
    return list;
  }

  private async openFile(fileId: string): Promise<Y.Text | null> {
    const guest = this.guest;
    if (guest === null) {
      return null;
    }
    if (this.open?.fileId === fileId) {
      return this.open.live;
    }
    if (this.notebook?.fileId === fileId) {
      return null;
    }
    const entry = guest.files().get(fileId);
    if (entry === undefined) {
      return null;
    }
    const kind = openability(entry, guest.canType);
    if (kind === 'protected') {
      this.showNotice(`${entry.path} is protected. Its contents never leave the host's computer.`);
      return null;
    }
    if (kind === 'binary') {
      await this.openBinary(fileId, entry.path);
      return null;
    }
    if (kind === 'notebook') {
      await this.openNotebook(fileId, entry.path);
      return null;
    }
    this.showNotice(`Opening ${entry.path}…`);
    let live: Y.Text;
    try {
      live = await guest.openText(fileId);
    } catch (error) {
      this.showNotice(error instanceof Error ? error.message : 'Could not open this file.');
      return null;
    }
    this.closeEditor();
    this.notice.hidden = true;
    clear(this.editorHost);
    const text = guest.editorText(fileId, live);
    const editor = createEditor({
      parent: this.editorHost,
      styleNonce: styleNonce(),
      text,
      path: entry.path,
      readOnly: kind === 'read_only',
      onActivity: (update) => {
        this.activity(update);
      },
      onLockRefused: () => {
        this.status.textContent = 'Someone has locked those lines.';
      },
    });
    this.open = { fileId, path: entry.path, editor, live };
    this.fileTitle.textContent =
      kind === 'read_only'
        ? `${entry.path} (read-only)`
        : guest.suggesting
          ? `${entry.path} (suggesting)`
          : entry.path;
    this.renderFiles();
    this.renderRemote();
    this.renderLocks();
    this.renderComments();
    this.renderSuggestions();
    this.renderMarks();
    this.sharePresence(false);
    return live;
  }

  private async openBinary(fileId: string, path: string): Promise<void> {
    const guest = this.guest;
    if (guest === null) {
      return;
    }
    this.showNotice(`Opening ${path}…`);
    let content: Uint8Array;
    try {
      content = await guest.readFile(fileId);
    } catch (error) {
      this.showNotice(fileErrorText(error instanceof HostRequestError ? error.code : 'failed'));
      return;
    }
    this.closeEditor();
    this.notice.hidden = true;
    this.binaryId = fileId;
    this.editorHost.replaceChildren(binaryView(path, content));
    this.fileTitle.textContent = `${path} (read-only)`;
    this.renderFiles();
    this.sharePresence(false);
  }

  private async openNotebook(fileId: string, path: string): Promise<void> {
    const guest = this.guest;
    if (guest === null) {
      return;
    }
    this.showNotice(`Opening ${path}…`);
    let doc: Y.Doc;
    try {
      doc = await guest.openNotebook(fileId);
    } catch (error) {
      this.showNotice(error instanceof Error ? error.message : 'Could not open this notebook.');
      return;
    }
    this.closeEditor();
    this.notice.hidden = true;
    clear(this.editorHost);
    const opened: OpenNotebook = {
      fileId,
      path,
      doc,
      active: null,
      activeEditor: null,
      view: new NotebookView({
        parent: this.editorHost,
        doc,
        styleNonce: styleNonce(),
        readOnly: !guest.canEdit,
        canRun: () => guest.hostPresent,
        run: (cellIds) => guest.runCells(fileId, cellIds),
        onActivity: (text, update) => {
          const current = this.notebook;
          if (current === null) {
            return;
          }
          if (update.focusChanged || update.selectionSet || update.docChanged) {
            current.active = text;
            current.activeEditor =
              current.view.cellTexts().find((entry) => entry.text === text)?.editor ?? null;
          }
          this.activity(update);
        },
        onError: (message) => {
          this.status.textContent = message;
        },
      }),
    };
    this.notebook = opened;
    this.fileTitle.textContent = guest.canEdit
      ? `${path} (notebook)`
      : `${path} (notebook, read-only)`;
    this.renderFiles();
    this.renderRemote();
    this.sharePresence(false);
  }

  private closeEditor(): void {
    this.open?.editor.destroy();
    this.open = null;
    this.notebook?.view.destroy();
    this.notebook = null;
    this.binaryId = null;
    this.copyEditor?.destroy();
    this.copyEditor = null;
  }

  private renderClassroom(): void {
    const guest = this.guest;
    if (guest === null) {
      return;
    }
    const interview = guest.classroom.interview();
    this.renderTimer(interview);
    const state = guest.classroom.state();
    const exercise = guest.classroom.exercise();
    const copies = [...guest.classroom.myCopies().keys()];
    const raised = guest.classroom.handRaised();
    const signature = JSON.stringify([
      state !== null,
      exercise?.id,
      exercise?.collectedAt,
      copies,
      raised,
    ]);
    if (signature === this.renderedClass) {
      return;
    }
    this.renderedClass = signature;
    if (exercise === null && this.copyEditor !== null) {
      this.closeEditor();
      clear(this.editorHost);
      this.fileTitle.textContent = '';
      this.showNotice('The exercise has ended. Choose a file to open it.');
    }
    this.classPanel.hidden = state === null;
    this.classPanel.replaceChildren();
    if (state === null) {
      return;
    }
    this.classPanel.append(
      el('h2', { text: 'Class' }),
      button(raised ? 'Lower my hand' : 'Raise my hand', () => {
        guest.classroom.raiseHand(!raised);
      }),
    );
    if (exercise !== null) {
      this.classPanel.append(
        el('p', {
          className: 'note',
          text:
            copies.length === 0
              ? `Exercise "${exercise.name}" is running. Your copy is on its way.`
              : `Exercise "${exercise.name}": only you and the host see your copy.`,
        }),
      );
      const list = el('ul', { className: 'tree' });
      for (const path of copies) {
        list.append(
          el(
            'li',
            {},
            button(
              path,
              () => {
                this.openCopy(path);
              },
              'tree-file',
            ),
          ),
        );
      }
      this.classPanel.append(list);
    }
  }

  private renderTimer(interview: InterviewState | null): void {
    if (interview === null) {
      this.timerLabel.textContent = '';
      if (this.timerTick !== null) {
        clearInterval(this.timerTick);
        this.timerTick = null;
      }
      return;
    }
    const tick = (): void => {
      const current = this.guest?.classroom.interview() ?? null;
      this.timerLabel.textContent = current === null ? '' : interviewTimerText(current, Date.now());
    };
    tick();
    if (interview.endedAt === null) {
      this.timerTick ??= setInterval(tick, 1_000);
    } else if (this.timerTick !== null) {
      clearInterval(this.timerTick);
      this.timerTick = null;
    }
  }

  private openCopy(path: string): void {
    const guest = this.guest;
    const doc = guest?.classroom.copyDoc(path) ?? null;
    if (guest === null || doc === null) {
      return;
    }
    this.closeEditor();
    this.notice.hidden = true;
    clear(this.editorHost);
    this.copyEditor = createEditor({
      parent: this.editorHost,
      styleNonce: styleNonce(),
      text: copyText(doc),
      path,
      readOnly: false,
      onActivity: () => undefined,
      onLockRefused: () => undefined,
    });
    this.fileTitle.textContent = `${path} (your copy)`;
    this.sharePresence(false);
  }

  private showNotice(message: string): void {
    this.notice.hidden = false;
    this.notice.textContent = message;
  }

  private refreshOpen(): void {
    const fileId = this.open?.fileId ?? this.notebook?.fileId ?? this.binaryId;
    if (fileId !== null && this.guest?.files().has(fileId) !== true) {
      this.closeEditor();
      clear(this.editorHost);
      this.fileTitle.textContent = '';
      this.showNotice('The host stopped sharing that file.');
    }
  }

  private refreshReadOnly(): void {
    if (this.notebook !== null && this.guest !== null) {
      this.notebook.view.setReadOnly(!this.guest.canEdit);
    }
    const open = this.open;
    const entry = open === null ? undefined : this.guest?.files().get(open.fileId);
    if (open !== null && entry !== undefined && this.guest !== null) {
      open.editor.setReadOnly(openability(entry, this.guest.canType) !== 'editable');
    }
  }

  private renderRemote(): void {
    const { guest, open, notebook } = this;
    if (guest !== null && notebook !== null) {
      const people = guest.people();
      notebook.view.setRemote((text) => remoteMarks(people, notebook.fileId, text));
    }
    if (guest === null || open === null) {
      return;
    }
    open.editor.setRemote(
      remoteMarks(guest.people(), open.fileId, open.live).map((mark) => ({
        ...mark,
        from: this.toEditor(mark.from),
        to: this.toEditor(mark.to),
        head: this.toEditor(mark.head),
      })),
    );
  }

  private renderLocks(): void {
    const { guest, open } = this;
    if (guest === null || open === null) {
      return;
    }
    const colors = new Map(guest.people().map((person) => [person.userId, person.color]));
    open.editor.setLocks(
      lockBands(
        guest.locks(open.fileId),
        guest.userId,
        open.live,
        (userId) => colors.get(userId) ?? 0,
      ).map((band) => ({ ...band, from: this.toEditor(band.from), to: this.toEditor(band.to) })),
    );
  }

  private activity(update: ViewUpdate): void {
    if (update.docChanged) {
      this.renderComments();
      this.renderSuggestions();
    }
    if (update.selectionSet || update.docChanged || update.viewportChanged) {
      const typed = update.transactions.some(
        (transaction) => transaction.isUserEvent('input') || transaction.isUserEvent('delete'),
      );
      this.sharePresence(typed);
    }
  }

  private sharePresence(typed: boolean): void {
    if (this.presenceTimer !== null) {
      clearTimeout(this.presenceTimer);
    }
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      const { guest, open, notebook } = this;
      if (guest === null || guest.isEnded) {
        return;
      }
      if (notebook !== null) {
        const text = notebook.active;
        const editor = notebook.activeEditor;
        if (text === null || editor === null) {
          guest.presence.update({ fileId: notebook.fileId, selections: [], visible: null });
          return;
        }
        const at = (offset: number) => toRelativePosition(text, offset);
        guest.presence.update({
          fileId: notebook.fileId,
          selections: editor.view.state.selection.ranges.slice(0, 64).map((range) => ({
            anchor: at(range.anchor),
            head: at(range.head),
          })),
          visible: null,
          ...(typed ? { typingAt: Date.now() } : {}),
        });
        return;
      }
      if (open === null) {
        guest.presence.update({ fileId: null, selections: [], visible: null });
        return;
      }
      const { view } = open.editor;
      const text = open.live;
      const at = (offset: number) => toRelativePosition(text, this.toLive(offset));
      guest.presence.update({
        fileId: open.fileId,
        selections: view.state.selection.ranges.slice(0, 64).map((range) => ({
          anchor: at(range.anchor),
          head: at(range.head),
        })),
        visible: {
          start: at(view.viewport.from),
          end: at(view.viewport.to),
        },
        ...(typed ? { typingAt: Date.now() } : {}),
      });
    }, PRESENCE_DELAY_MS);
  }

  private async followTo(state: PresenceState): Promise<void> {
    if (state.fileId === null) {
      return;
    }
    const text = await this.openFile(state.fileId);
    const notebook = this.notebook;
    if (notebook?.fileId === state.fileId) {
      const position = state.selections[0]?.head ?? state.visible?.start;
      if (position !== undefined) {
        for (const entry of notebook.view.cellTexts()) {
          const index = toAbsoluteIndex(entry.text, position);
          if (index !== null) {
            notebook.view.revealText(entry.text, index);
            break;
          }
        }
      }
      return;
    }
    const open = this.open;
    if (text === null || open?.fileId !== state.fileId) {
      return;
    }
    const position = state.selections[0]?.head ?? state.visible?.start;
    const index = position === undefined ? null : toAbsoluteIndex(text, position);
    if (index !== null) {
      open.editor.reveal(this.toEditor(index));
    }
  }

  private renderComments(): void {
    const { guest, open } = this;
    this.commentForm.hidden = guest === null || open === null;
    if (guest === null || open === null) {
      this.renderedThreads = '';
      this.threadList.replaceChildren(
        el('p', { className: 'note', text: 'Open a file to see its comments.' }),
      );
      return;
    }
    const views = threadsForFile(guest.comments.threads(), open.fileId, open.live);
    open.editor.setCommentLines(
      views
        .filter((view) => !view.thread.resolved && view.line !== null)
        .map((view) => view.line ?? 0),
    );
    const signature = JSON.stringify([open.fileId, views]);
    if (signature === this.renderedThreads) {
      return;
    }
    this.renderedThreads = signature;
    const drafts = new Map(
      [...this.threadList.querySelectorAll<HTMLInputElement>('input.reply')].map((input) => [
        input.dataset['thread'] ?? '',
        { value: input.value, focused: document.activeElement === input },
      ]),
    );
    this.threadList.replaceChildren();
    if (views.length === 0) {
      this.threadList.append(el('p', { className: 'note', text: 'No comments on this file yet.' }));
    }
    for (const view of views) {
      const reply = el('input', { className: 'reply' });
      reply.dataset['thread'] = view.threadId;
      reply.placeholder = 'Reply';
      reply.maxLength = 10_000;
      reply.addEventListener('keydown', (event) => {
        const body = reply.value.trim();
        if (event.key === 'Enter' && body.length > 0) {
          this.runComment(guest.comments.request({ kind: 'reply', threadId: view.threadId, body }));
          reply.value = '';
        }
      });
      this.threadList.append(
        el(
          'article',
          { className: view.thread.resolved ? 'thread resolved' : 'thread' },
          button(
            view.line === null ? 'Line removed' : `Line ${String(view.line)}`,
            () => {
              const index = this.indexOfLine(view.line);
              if (index !== null) {
                this.open?.editor.reveal(index);
              }
            },
            'link',
          ),
          ...view.thread.comments.map((comment) =>
            el(
              'div',
              { className: 'comment' },
              el('strong', { text: comment.name }),
              el('p', { text: comment.body }),
            ),
          ),
          reply,
          button(
            view.thread.resolved ? 'Reopen' : 'Resolve',
            () => {
              this.runComment(
                guest.comments.request({
                  kind: 'resolve',
                  threadId: view.threadId,
                  resolved: !view.thread.resolved,
                }),
              );
            },
            'link',
          ),
        ),
      );
      const draft = drafts.get(view.threadId);
      if (draft !== undefined) {
        reply.value = draft.value;
        if (draft.focused) {
          reply.focus();
        }
      }
    }
  }

  private addComment(): void {
    const { guest, open } = this;
    const body = this.commentInput.value.trim();
    if (guest === null || open === null || body.length === 0) {
      return;
    }
    const range = open.editor.view.state.selection.main;
    const text = open.live;
    this.runComment(
      guest.comments.request({
        kind: 'add',
        fileId: open.fileId,
        start: toRelativePosition(text, this.toLive(range.from)),
        end: toRelativePosition(text, this.toLive(range.to)),
        body,
      }),
    );
    this.commentInput.value = '';
  }

  private runComment(work: Promise<CommentOutcome>): void {
    this.commentError.textContent = '';
    work.then(
      (outcome) => {
        if (!outcome.ok) {
          this.commentError.textContent = commentErrorText(outcome.error);
        }
      },
      (failure: unknown) => {
        this.commentError.textContent =
          failure instanceof Error ? failure.message : 'The comment was not saved.';
      },
    );
  }

  private indexOfLine(line: number | null): number | null {
    const open = this.open;
    if (open === null || line === null) {
      return null;
    }
    const content = open.live.toJSON();
    let offset = 0;
    for (let current = 1; current < line; current += 1) {
      const next = content.indexOf('\n', offset);
      if (next === -1) {
        return content.length;
      }
      offset = next + 1;
    }
    return lineAt(content, offset) === line ? this.toEditor(offset) : null;
  }

  private renderSuggestions(): void {
    const { guest, open } = this;
    if (guest === null) {
      return;
    }
    const colors = new Map(guest.people().map((person) => [person.userId, person.color]));
    const draft = open === null ? null : guest.draftOf(open.fileId);
    const views =
      open === null
        ? []
        : suggestionsForFile(guest.suggestions.suggestions(), open.fileId, open.live);
    if (open !== null) {
      open.editor.setSuggestions(
        draft === null
          ? suggestionMarks(views, (userId) => colors.get(userId) ?? 0)
          : ownSuggestionMarks(draft),
      );
    }
    const canReview = guest.suggestions.canReview();
    const all = [...guest.suggestions.suggestions()].filter(
      ([, suggestion]) => canReview || suggestion.authorId === guest.userId,
    );
    const signature = JSON.stringify([all, canReview, guest.suggesting]);
    if (signature === this.renderedSuggestions) {
      return;
    }
    this.renderedSuggestions = signature;
    this.suggestionsPanel.hidden = all.length === 0 && !guest.suggesting;
    this.suggestionList.replaceChildren();
    if (all.length === 0) {
      this.suggestionList.append(
        el('p', {
          className: 'note',
          text: guest.suggesting
            ? 'You are suggesting. Type in a file and the host or an editor accepts your changes.'
            : 'No suggestions waiting.',
        }),
      );
    }
    for (const [id, suggestion] of all) {
      const mine = suggestion.authorId === guest.userId;
      const actions = el('div', { className: 'actions' });
      if (canReview) {
        actions.append(
          button(
            'Accept',
            () => {
              this.runSuggestion(guest.suggestions.request({ kind: 'accept', ids: [id] }));
            },
            'button primary',
          ),
        );
      }
      actions.append(
        button(mine && !canReview ? 'Withdraw' : 'Reject', () => {
          this.runSuggestion(guest.suggestions.request({ kind: 'reject', ids: [id] }));
        }),
      );
      const path = guest.files().get(suggestion.fileId)?.path ?? 'a shared file';
      const item = el(
        'article',
        { className: 'suggestion' },
        el('p', { className: 'meta', text: `${mine ? 'You' : suggestion.name} · ${path}` }),
        el('p', { text: describeChange(suggestion.original, suggestion.insert) }),
        actions,
      );
      item.addEventListener('dblclick', () => {
        void this.openFile(suggestion.fileId);
      });
      this.suggestionList.append(item);
    }
  }

  private renderAi(): void {
    const guest = this.guest;
    if (guest === null) {
      return;
    }
    const state = guest.ai.state();
    const messages = guest.ai.messages();
    const files = aiFileViews(guest.ai.files());
    const canAsk = state !== null && guest.ai.canAsk();
    const canReview = state !== null && guest.ai.canReview();
    const signature = JSON.stringify([state, messages, files, canAsk, canReview]);
    if (signature === this.renderedAi) {
      return;
    }
    this.renderedAi = signature;
    this.aiPanel.hidden = state === null;
    this.aiBanner.textContent =
      state === null ? '' : `${aiBannerText(state)}${state.busy ? ' Working…' : ''}`;
    this.aiMessages.replaceChildren(
      ...messages.map(([, message]) =>
        el(
          'article',
          { className: `ai-message ${message.kind}` },
          el('p', {
            className: 'meta',
            text: `${message.authorId === guest.userId ? 'You' : message.name} · ${clockTime(message.at)}`,
          }),
          el('p', { className: 'ai-text', text: message.text }),
        ),
      ),
    );
    this.aiFiles.replaceChildren();
    if (files.length > 0) {
      this.aiFiles.append(
        el('p', {
          className: 'meta',
          text: canReview ? 'File changes waiting for you' : 'File changes waiting for review',
        }),
      );
    }
    for (const change of files) {
      const actions = el('div', { className: 'actions' });
      if (canReview) {
        actions.append(
          button(
            'Accept',
            () => {
              this.decideAi(change.id, true);
            },
            'button primary',
          ),
          button('Decline', () => {
            this.decideAi(change.id, false);
          }),
        );
      }
      this.aiFiles.append(
        el(
          'article',
          { className: 'suggestion' },
          el('p', { text: change.label }),
          change.preview.length > 0 && el('pre', { className: 'ai-preview', text: change.preview }),
          actions,
        ),
      );
    }
    this.aiComposer.hidden = !canAsk;
    this.aiMessages.lastElementChild?.scrollIntoView({ block: 'nearest' });
  }

  private askAi(): void {
    const { guest, open } = this;
    const text = this.aiInput.value.trim();
    if (guest === null || text.length === 0) {
      return;
    }
    let lines: { start: number; end: number } | null = null;
    if (open !== null) {
      const range = open.editor.view.state.selection.main;
      const content = open.live.toJSON();
      lines = {
        start: lineAt(content, this.toLive(range.from)),
        end: lineAt(content, this.toLive(range.to)),
      };
    }
    this.aiInput.value = '';
    this.runAi(guest.ai.ask({ text, fileId: open?.fileId ?? null, lines }));
  }

  private decideAi(id: string, accept: boolean): void {
    const guest = this.guest;
    if (guest !== null) {
      this.runAi(guest.ai.decide(id, accept));
    }
  }

  private runAi(work: Promise<AiOutcome>): void {
    this.aiError.textContent = '';
    work.then(
      (outcome) => {
        if (!outcome.ok) {
          this.aiError.textContent = aiErrorText(outcome.error);
        }
      },
      (failure: unknown) => {
        this.aiError.textContent =
          failure instanceof Error ? failure.message : 'The host did not answer.';
      },
    );
  }

  private runSuggestion(work: Promise<SuggestionOutcome>): void {
    this.suggestionError.textContent = '';
    work.then(
      (outcome) => {
        if (!outcome.ok) {
          this.suggestionError.textContent = suggestionErrorText(outcome.error);
        }
      },
      (failure: unknown) => {
        this.suggestionError.textContent =
          failure instanceof Error ? failure.message : 'The host did not answer.';
      },
    );
  }

  private end(message: string): void {
    this.closeEditor();
    for (const panel of this.panels.splice(0)) {
      panel.dispose();
    }
    if (this.timerTick !== null) {
      clearInterval(this.timerTick);
      this.timerTick = null;
    }
    this.guest = null;
    this.root.replaceChildren(
      el(
        'main',
        { className: 'join' },
        el('h1', { text: 'Session closed' }),
        el('p', { text: message }),
        button(
          'Join again',
          () => {
            this.showJoin();
          },
          'button primary',
        ),
      ),
    );
  }
}
