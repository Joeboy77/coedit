import {
  GuestClassroom,
  INTERVIEW_DURATIONS_MINUTES,
  interviewTimerText,
  LOCAL_ORIGIN,
  MAX_EXERCISE_FILES,
  MAX_NOTE_CHARS,
  type Unsubscribe,
} from '@coedit/core';
import * as vscode from 'vscode';
import { z } from 'zod';
import type { HostSession } from '../session/hostSession.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from '../ui/commandIds.js';
import {
  CLASSROOM_ON_TEXT,
  folderName,
  interviewSummary,
  safeRelativePath,
} from './classroomText.js';
import { copyIdOf, copyUri, type CopyFileSystem } from './copyFiles.js';

export const CLASSROOM_CONTEXT = {
  on: 'coedit.classroom.on',
  exercise: 'coedit.classroom.exercise',
  handRaised: 'coedit.classroom.handRaised',
  interview: 'coedit.interview.on',
} as const;

const exerciseArgsSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(80),
    paths: z.array(z.string().min(1)).min(1).max(MAX_EXERCISE_FILES),
  })
  .optional();
const openCopyArgsSchema = z
  .strictObject({ student: z.string().min(1).optional(), path: z.string().min(1) })
  .optional();
const noteArgsSchema = z
  .strictObject({
    body: z.string().trim().min(1).max(MAX_NOTE_CHARS),
    line: z.number().int().min(1).optional(),
  })
  .optional();
const collectArgsSchema = z.strictObject({ folder: z.string().min(1) }).optional();
const interviewArgsSchema = z
  .strictObject({ minutes: z.number().int().positive().max(1_440).nullable() })
  .optional();
const lowerArgsSchema = z.strictObject({ userId: z.string().min(1) }).optional();

function isHost(session: Session | null): session is HostSession {
  return session?.role === 'host';
}

function formatTime(at: number): string {
  return new Date(at).toLocaleString();
}

interface InterviewLog {
  readonly people: Set<string>;
  readonly changes: Map<string, Set<string>>;
  readonly stops: Unsubscribe[];
}

export class SharedClassroom implements vscode.Disposable {
  private readonly disposables: { dispose(): unknown }[] = [];
  private readonly unsubscribeSessions: Unsubscribe;
  private readonly hands: vscode.StatusBarItem;
  private readonly timer: vscode.StatusBarItem;
  private readonly notes: vscode.CommentController;
  private readonly threads: vscode.CommentThread[] = [];
  private stopSession: Unsubscribe | null = null;
  private bound: Session | null = null;
  private lastExercise: string | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private log: InterviewLog | null = null;

  constructor(
    private readonly sessions: SessionManager,
    private readonly copies: CopyFileSystem,
    private readonly storage: vscode.Uri,
    private readonly onError: (error: unknown) => void,
  ) {
    this.hands = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
    this.timer = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 97);
    this.notes = vscode.comments.createCommentController('coedit.copyNotes', 'Exercise notes');
    const command = (id: string, action: (args?: unknown) => Promise<unknown>) =>
      vscode.commands.registerCommand(id, (args?: unknown) => this.guard(() => action(args)));
    this.disposables.push(
      this.hands,
      this.timer,
      this.notes,
      command(COMMAND_IDS.classroomStart, () => this.start()),
      command(COMMAND_IDS.classroomStop, () => this.stop()),
      command(COMMAND_IDS.classroomRaiseHand, () => this.toggleHand()),
      command(COMMAND_IDS.classroomLowerHand, (args) => this.lowerHand(args)),
      command(COMMAND_IDS.classroomStartExercise, (args) => this.startExercise(args)),
      command(COMMAND_IDS.classroomOpenCopy, (args) => this.openCopy(args)),
      command(COMMAND_IDS.classroomAddNote, (args) => this.addNote(args)),
      command(COMMAND_IDS.classroomCollect, (args) => this.collect(args)),
      command(COMMAND_IDS.classroomEndExercise, () => this.endExercise()),
      command(COMMAND_IDS.interviewStart, (args) => this.startInterview(args)),
      command(COMMAND_IDS.interviewNotes, () => this.openInterviewNotes()),
      command(COMMAND_IDS.interviewEnd, () => this.endInterview()),
    );
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.bind(session);
    });
    this.bind(sessions.current);
  }

  dispose(): void {
    this.unsubscribeSessions();
    this.unbind();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private async start(): Promise<void> {
    const session = this.requireHost();
    session.classroom.start();
    void vscode.window.showInformationMessage(CLASSROOM_ON_TEXT);
    return Promise.resolve();
  }

  private async stop(): Promise<void> {
    const session = this.requireHost();
    session.classroom.stop();
    this.copies.closeAll();
    return Promise.resolve();
  }

  private async toggleHand(): Promise<boolean> {
    const classroom = this.require().classroom;
    if (!(classroom instanceof GuestClassroom)) {
      throw new Error('Only students raise a hand.');
    }
    if (classroom.state() === null) {
      throw new Error('The host has not turned on classroom mode.');
    }
    const raised = !classroom.handRaised();
    classroom.raiseHand(raised);
    return Promise.resolve(raised);
  }

  private async lowerHand(raw?: unknown): Promise<void> {
    const session = this.requireHost();
    const given = lowerArgsSchema.parse(raw);
    const names = this.names(session);
    const userId =
      given?.userId ??
      (
        await vscode.window.showQuickPick(
          session.classroom.raisedHands().map(([id, at]) => ({
            id,
            label: names.get(id) ?? 'Someone',
            description: `since ${new Date(at).toLocaleTimeString()}`,
          })),
          { placeHolder: 'Lower whose hand?' },
        )
      )?.id;
    if (userId !== undefined) {
      session.classroom.lowerHand(userId);
    }
  }

  private async startExercise(raw?: unknown): Promise<string | null> {
    const session = this.requireHost();
    if (session.classroom.state() === null) {
      session.classroom.start();
    }
    const given = exerciseArgsSchema.parse(raw);
    const files = session.files.sharedTextFiles();
    const picked =
      given?.paths ??
      (
        await vscode.window.showQuickPick(
          files.map((file) => ({ label: file.path })),
          { canPickMany: true, placeHolder: 'Choose the files each student gets a copy of' },
        )
      )?.map((item) => item.label);
    if (picked === undefined || picked.length === 0) {
      return null;
    }
    const name =
      given?.name ??
      (await vscode.window.showInputBox({
        prompt: 'Name the exercise',
        value: 'Exercise',
        validateInput: (value) => (value.trim().length === 0 ? 'Enter a name.' : null),
      }));
    if (name === undefined) {
      return null;
    }
    const contents = [];
    for (const path of picked) {
      const file = files.find((item) => item.path === path);
      const shared = file === undefined ? null : await session.texts.ensure(file.fileId);
      if (shared === null) {
        throw new Error(`${path} is not a shared text file.`);
      }
      contents.push({ path, content: shared.text.toJSON() });
    }
    const students = session.guests().map((guest) => guest.userId);
    const exercise = session.classroom.startExercise(name, contents, students);
    this.lastExercise = exercise.id;
    void vscode.window.showInformationMessage(
      `Started "${exercise.name}". ${String(students.length)} student${students.length === 1 ? '' : 's'} got a private copy; people who join later get one too.`,
    );
    return exercise.id;
  }

  private async openCopy(raw?: unknown): Promise<string | null> {
    const session = this.require();
    const given = openCopyArgsSchema.parse(raw);
    const exercise = session.classroom.exercise();
    if (exercise === null) {
      throw new Error('There is no exercise running.');
    }
    if (isHost(session)) {
      const names = this.names(session);
      const student =
        given?.student ??
        (
          await vscode.window.showQuickPick(
            session.classroom.students().map((id) => ({ id, label: names.get(id) ?? id })),
            { placeHolder: 'Whose copy do you want to open?' },
          )
        )?.id;
      if (student === undefined) {
        return null;
      }
      const path = given?.path ?? (await this.pickPath(exercise.paths));
      const copyId = path === undefined ? null : session.classroom.copyIdOf(student, path);
      const doc = path === undefined ? null : session.classroom.copyDoc(student, path);
      if (path === undefined || copyId === null || doc === null) {
        return null;
      }
      return this.show(copyId, doc, copyUri(copyId, names.get(student) ?? 'student', path));
    }
    const classroom = session.classroom;
    if (!(classroom instanceof GuestClassroom)) {
      return null;
    }
    const path = given?.path ?? (await this.pickPath(exercise.paths));
    const copyId = path === undefined ? null : classroom.copyIdOf(path);
    const doc = path === undefined ? null : classroom.copyDoc(path);
    if (path === undefined || copyId === null || doc === null) {
      return null;
    }
    return this.show(copyId, doc, copyUri(copyId, 'my copy', path));
  }

  private async addNote(raw?: unknown): Promise<boolean> {
    const session = this.require();
    const given = noteArgsSchema.parse(raw);
    const editor = vscode.window.activeTextEditor;
    const copyId = editor === undefined ? null : copyIdOf(editor.document.uri);
    if (editor === undefined || copyId === null) {
      throw new Error('Open an exercise copy first.');
    }
    const body =
      given?.body ??
      (await vscode.window.showInputBox({
        prompt: `Note on line ${String(editor.selection.active.line + 1)}`,
        validateInput: (value) =>
          value.trim().length === 0 || value.length > MAX_NOTE_CHARS ? 'Enter a short note.' : null,
      }));
    if (body === undefined) {
      return false;
    }
    const added = session.classroom.addNote(
      copyId,
      given?.line ?? editor.selection.active.line + 1,
      body.trim(),
    );
    this.refresh();
    return added;
  }

  private async collect(raw?: unknown): Promise<string | null> {
    const session = this.requireHost();
    const given = collectArgsSchema.parse(raw);
    const exercise = session.classroom.exercise();
    if (exercise === null) {
      throw new Error('There is no exercise to collect.');
    }
    const folder =
      given === undefined
        ? (
            await vscode.window.showOpenDialog({
              canSelectFolders: true,
              canSelectFiles: false,
              openLabel: 'Collect Here',
            })
          )?.[0]
        : vscode.Uri.file(given.folder);
    if (folder === undefined) {
      return null;
    }
    const collected = session.classroom.collect();
    const names = this.names(session);
    const base = vscode.Uri.joinPath(folder, folderName(exercise.name, new Set()));
    const taken = new Set<string>();
    let written = 0;
    for (const [student, files] of collected) {
      const name = folderName(names.get(student) ?? student, taken);
      taken.add(name.toLowerCase());
      for (const [path, content] of files) {
        const safe = safeRelativePath(path);
        if (safe === null) {
          continue;
        }
        await vscode.workspace.fs.writeFile(
          vscode.Uri.joinPath(base, name, ...safe.split('/')),
          new TextEncoder().encode(content),
        );
        written += 1;
      }
    }
    void vscode.window.showInformationMessage(
      `Collected ${String(collected.size)} student${collected.size === 1 ? '' : 's'}' work (${String(written)} files) into ${base.fsPath}.`,
    );
    return base.fsPath;
  }

  private async endExercise(): Promise<void> {
    const session = this.requireHost();
    session.classroom.endExercise();
    this.copies.closeAll();
    return Promise.resolve();
  }

  private async startInterview(raw?: unknown): Promise<void> {
    const session = this.requireHost();
    const given = interviewArgsSchema.parse(raw);
    const minutes =
      given === undefined
        ? (
            await vscode.window.showQuickPick(
              [
                ...INTERVIEW_DURATIONS_MINUTES.map(
                  (value): { label: string; value: number | null } => ({
                    label: `${String(value)} minutes`,
                    value,
                  }),
                ),
                { label: 'No time limit', value: null },
              ],
              { placeHolder: 'How long is the interview?' },
            )
          )?.value
        : given.minutes;
    if (minutes === undefined) {
      return;
    }
    session.classroom.startInterview(minutes === null ? null : minutes * 60_000);
    this.trackInterview(session);
  }

  private async openInterviewNotes(): Promise<string> {
    const session = this.requireHost();
    const uri = this.notesUri(session);
    try {
      await vscode.workspace.fs.stat(uri);
    } catch {
      await vscode.workspace.fs.writeFile(
        uri,
        new TextEncoder().encode(
          '# Interview notes\n\nOnly you can see these notes. They stay on this computer and are added to the summary when the interview ends.\n\n',
        ),
      );
    }
    await vscode.window.showTextDocument(uri, { preview: false });
    return uri.fsPath;
  }

  private async endInterview(): Promise<string | null> {
    const session = this.requireHost();
    const ended = session.classroom.endInterview();
    if (ended === null) {
      throw new Error('There is no interview running.');
    }
    const notesUri = this.notesUri(session);
    const open = vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === notesUri.toString(),
    );
    if (open?.isDirty === true) {
      await open.save();
    }
    const notes = await vscode.workspace.fs.readFile(notesUri).then(
      (bytes) => new TextDecoder().decode(bytes),
      () => '',
    );
    const log = this.log;
    for (const guest of session.guests()) {
      log?.people.add(guest.name);
    }
    const summary = interviewSummary({
      title: `Interview on ${formatTime(ended.startedAt)}`,
      interview: ended,
      now: Date.now(),
      participants: [...(log?.people ?? [])].sort(),
      changes: log?.changes ?? new Map(),
      notes: notes.replace(/^# Interview notes\n+Only you can see these notes\.[^\n]*\n*/, ''),
      formatTime,
    });
    this.stopTracking();
    const uri = vscode.Uri.joinPath(
      this.storage,
      'interviews',
      `${session.roomId}-summary-${String(ended.startedAt)}.md`,
    );
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(summary));
    await vscode.window.showTextDocument(uri, { preview: false });
    return uri.fsPath;
  }

  private notesUri(session: HostSession): vscode.Uri {
    return vscode.Uri.joinPath(this.storage, 'interviews', `${session.roomId}-notes.md`);
  }

  private trackInterview(session: HostSession): void {
    this.stopTracking();
    const names = (): Map<string, string> => this.names(session);
    const log: InterviewLog = { people: new Set(), changes: new Map(), stops: [] };
    const addPeople = (): void => {
      for (const guest of session.guests()) {
        log.people.add(guest.name);
      }
    };
    const changed = (fileId: string, userIds: readonly string[]): void => {
      const path = session.files.sharedTextFiles().find((file) => file.fileId === fileId)?.path;
      if (path === undefined) {
        return;
      }
      const set = log.changes.get(path) ?? new Set<string>();
      const known = names();
      for (const userId of userIds) {
        set.add(known.get(userId) ?? 'Someone');
      }
      log.changes.set(path, set);
    };
    addPeople();
    log.stops.push(
      session.presence.onChange.on(addPeople),
      session.onDidAuthor.on((change) => {
        changed(change.fileId, change.userIds);
      }),
      session.texts.onDidChangeText.on((change) => {
        if (change.origin === LOCAL_ORIGIN) {
          changed(change.fileId, [session.classroom.userId]);
        }
      }),
    );
    this.log = log;
  }

  private stopTracking(): void {
    for (const stop of this.log?.stops ?? []) {
      stop();
    }
    this.log = null;
  }

  private async pickPath(paths: readonly string[]): Promise<string | undefined> {
    if (paths.length === 1) {
      return paths[0];
    }
    return (
      await vscode.window.showQuickPick(
        paths.map((path) => ({ label: path })),
        { placeHolder: 'Which file?' },
      )
    )?.label;
  }

  private async show(
    copyId: string,
    doc: Parameters<CopyFileSystem['open']>[1],
    uri: vscode.Uri,
  ): Promise<string> {
    const opened = this.copies.open(copyId, doc, uri);
    await vscode.window.showTextDocument(opened, { preview: false });
    this.refresh();
    return opened.toString();
  }

  private names(session: Session): Map<string, string> {
    const names = new Map(session.presence.people().map((person) => [person.userId, person.name]));
    if (isHost(session)) {
      for (const guest of session.guests()) {
        names.set(guest.userId, guest.name);
      }
    }
    return names;
  }

  private bind(session: Session | null): void {
    this.unbind();
    this.bound = session;
    this.lastExercise = session?.classroom.exercise()?.id ?? null;
    if (session !== null) {
      this.stopSession = session.classroom.onDidChange.on(() => {
        this.changed(session);
      });
    }
    this.refresh();
  }

  private unbind(): void {
    this.stopSession?.();
    this.stopSession = null;
    this.stopTracking();
    this.copies.closeAll();
    this.bound = null;
    if (this.ticker !== null) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private changed(session: Session): void {
    const exercise = session.classroom.exercise();
    const classroom = session.classroom;
    if (exercise === null) {
      this.copies.closeAll();
      this.lastExercise = null;
    } else if (exercise.id !== this.lastExercise) {
      if (!(classroom instanceof GuestClassroom)) {
        this.lastExercise = exercise.id;
      } else if (classroom.myCopies().size > 0) {
        this.lastExercise = exercise.id;
        void vscode.window
          .showInformationMessage(
            `The host started the exercise "${exercise.name}". You have your own private copy to work in.`,
            'Open My Copy',
          )
          .then((choice) => {
            if (choice !== undefined) {
              void vscode.commands.executeCommand(COMMAND_IDS.classroomOpenCopy);
            }
          });
      }
    }
    this.refresh();
  }

  private refresh(): void {
    const session = this.bound;
    const classroom = session?.classroom.state() ?? null;
    const interview = session?.classroom.interview() ?? null;
    const raised = session?.classroom.handRaised() ?? false;
    void vscode.commands.executeCommand('setContext', CLASSROOM_CONTEXT.on, classroom !== null);
    void vscode.commands.executeCommand(
      'setContext',
      CLASSROOM_CONTEXT.exercise,
      classroom?.exercise !== null && classroom !== null,
    );
    void vscode.commands.executeCommand('setContext', CLASSROOM_CONTEXT.handRaised, raised);
    void vscode.commands.executeCommand(
      'setContext',
      CLASSROOM_CONTEXT.interview,
      interview !== null && interview.endedAt === null,
    );
    if (session === null || classroom === null) {
      this.hands.hide();
    } else if (isHost(session)) {
      const count = session.classroom.raisedHands().length;
      this.hands.text = `✋ ${String(count)}`;
      this.hands.tooltip = count === 0 ? 'No hands raised' : 'Lower a raised hand';
      this.hands.command = COMMAND_IDS.classroomLowerHand;
      this.hands.show();
    } else {
      this.hands.text = raised ? '✋ Hand raised' : '✋ Raise hand';
      this.hands.tooltip = raised ? 'Lower your hand' : 'Raise your hand';
      this.hands.command = COMMAND_IDS.classroomRaiseHand;
      this.hands.show();
    }
    if (interview === null) {
      this.timer.hide();
      if (this.ticker !== null) {
        clearInterval(this.ticker);
        this.ticker = null;
      }
    } else {
      const tick = (): void => {
        const current = this.bound?.classroom.interview() ?? null;
        if (current !== null) {
          this.timer.text = `$(clock) ${interviewTimerText(current, Date.now())}`;
        }
      };
      tick();
      this.timer.show();
      if (interview.endedAt === null && this.ticker === null) {
        this.ticker = setInterval(tick, 1_000);
      } else if (interview.endedAt !== null && this.ticker !== null) {
        clearInterval(this.ticker);
        this.ticker = null;
      }
    }
    this.renderNotes(session);
  }

  private renderNotes(session: Session | null): void {
    for (const thread of this.threads.splice(0)) {
      thread.dispose();
    }
    if (session === null) {
      return;
    }
    for (const copyId of this.copies.openCopies()) {
      const uri = this.copies.uriOf(copyId);
      if (uri === null) {
        continue;
      }
      const byLine = new Map<number, vscode.Comment[]>();
      for (const note of session.classroom.notes(copyId)) {
        const list = byLine.get(note.line) ?? [];
        list.push({
          body: new vscode.MarkdownString().appendText(note.body),
          mode: vscode.CommentMode.Preview,
          author: { name: note.name },
          timestamp: new Date(note.at),
        });
        byLine.set(note.line, list);
      }
      for (const [line, comments] of byLine) {
        const thread = this.notes.createCommentThread(
          uri,
          new vscode.Range(line - 1, 0, line - 1, 0),
          comments,
        );
        thread.canReply = false;
        thread.label = 'Exercise notes';
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        this.threads.push(thread);
      }
    }
  }

  private require(): Session {
    const session = this.sessions.current;
    if (session === null) {
      throw new Error('Start or join a CoEdit session first.');
    }
    return session;
  }

  private requireHost(): HostSession {
    const session = this.sessions.current;
    if (!isHost(session)) {
      throw new Error('Only the host can do that.');
    }
    return session;
  }

  private async guard<T>(action: () => Promise<T>): Promise<T | null> {
    try {
      return await action();
    } catch (error) {
      this.onError(error);
      return null;
    }
  }
}
