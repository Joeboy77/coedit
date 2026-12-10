import { randomId } from '@coedit/protocol';
import * as Y from 'yjs';
import { Emitter, type Unsubscribe } from '../emitter.js';
import {
  decodeFilePayload,
  encodeFilePayload,
  fromBase64,
  toBase64,
} from '../files/fileMessages.js';
import { REMOTE_ORIGIN } from '../origins.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import { ROOM_MAPS } from '../roomDocument.js';
import {
  addCopyNote,
  copyText,
  MAX_COPY_CHARS,
  MAX_EXERCISE_FILES,
  MAX_STUDENTS,
  newCopyDoc,
  readClassroom,
  readCopyNotes,
  readInterview,
  writeClassroom,
  writeInterview,
  type ClassroomState,
  type CopyNote,
  type Exercise,
  type InterviewState,
} from './classroomRoom.js';

export const MAX_COPY_UPDATE_BYTES = 2 * 1024 * 1024;

export type ClassroomClient = Pick<RoomClient, 'send' | 'onMessage' | 'roleOf' | 'profileOf'>;

export interface ClassroomOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: ClassroomClient;
  readonly userId: string;
  readonly hostUserId: string;
  readonly newId?: () => string;
  readonly now?: () => number;
}

export interface ExerciseFile {
  readonly path: string;
  readonly content: string;
}

interface Channel {
  readonly doc: Y.Doc;
  readonly peer: string;
  readonly stop: () => void;
}

export class CopyChannel {
  readonly onDidChange = new Emitter<string>();
  private readonly channels = new Map<string, Channel>();
  private readonly unsubscribe: Unsubscribe;

  constructor(
    private readonly roomId: string,
    private readonly client: Pick<RoomClient, 'send' | 'onMessage'>,
  ) {
    this.unsubscribe = client.onMessage.on((message) => {
      if (message.docId === roomId) {
        this.receive(message);
      }
    });
  }

  add(copyId: string, doc: Y.Doc, peer: string): void {
    this.remove(copyId);
    const observer = (update: Uint8Array, origin: unknown): void => {
      if (origin !== REMOTE_ORIGIN) {
        this.sendUpdate(copyId, peer, update);
      }
      this.onDidChange.emit(copyId);
    };
    doc.on('update', observer);
    this.channels.set(copyId, {
      doc,
      peer,
      stop: () => {
        doc.off('update', observer);
      },
    });
    this.requestSync(copyId, peer, doc, false);
  }

  has(copyId: string): boolean {
    return this.channels.has(copyId);
  }

  doc(copyId: string): Y.Doc | null {
    return this.channels.get(copyId)?.doc ?? null;
  }

  resync(peer: string): void {
    for (const [copyId, channel] of this.channels) {
      if (channel.peer === peer) {
        this.requestSync(copyId, peer, channel.doc, false);
      }
    }
  }

  remove(copyId: string): void {
    const channel = this.channels.get(copyId);
    if (channel !== undefined) {
      channel.stop();
      this.channels.delete(copyId);
    }
  }

  dispose(): void {
    this.unsubscribe();
    for (const copyId of [...this.channels.keys()]) {
      this.remove(copyId);
    }
    this.onDidChange.clear();
  }

  private requestSync(copyId: string, peer: string, doc: Y.Doc, answer: boolean): void {
    this.client.send(
      'copy-sync',
      this.roomId,
      encodeFilePayload('copy-sync', {
        copyId,
        stateVector: toBase64(Y.encodeStateVector(doc)),
        answer,
      }),
      peer,
    );
  }

  private sendUpdate(copyId: string, peer: string, update: Uint8Array): void {
    if (update.byteLength === 0 || update.byteLength > MAX_COPY_UPDATE_BYTES) {
      return;
    }
    this.client.send(
      'copy-update',
      this.roomId,
      encodeFilePayload('copy-update', { copyId, update: toBase64(update) }),
      peer,
    );
  }

  private receive(message: ReceivedMessage): void {
    if (message.type === 'copy-sync') {
      const payload = decodeFilePayload('copy-sync', message.payload);
      const channel = payload === null ? undefined : this.channels.get(payload.copyId);
      if (payload === null || channel?.peer !== message.from) {
        return;
      }
      let missing: Uint8Array;
      try {
        missing = Y.encodeStateAsUpdate(channel.doc, fromBase64(payload.stateVector));
      } catch {
        return;
      }
      this.sendUpdate(payload.copyId, message.from, missing);
      if (!payload.answer) {
        this.requestSync(payload.copyId, message.from, channel.doc, true);
      }
      return;
    }
    if (message.type === 'copy-update') {
      const payload = decodeFilePayload('copy-update', message.payload);
      const channel = payload === null ? undefined : this.channels.get(payload.copyId);
      if (payload === null || channel?.peer !== message.from) {
        return;
      }
      try {
        Y.applyUpdate(channel.doc, fromBase64(payload.update), REMOTE_ORIGIN);
      } catch {
        return;
      }
      if (copyText(channel.doc).length > MAX_COPY_CHARS) {
        const text = copyText(channel.doc);
        channel.doc.transact(() => {
          text.delete(MAX_COPY_CHARS, text.length - MAX_COPY_CHARS);
        });
      }
    }
  }
}

abstract class RoomClassroom {
  readonly onDidChange = new Emitter<undefined>();
  protected readonly unsubscribes: Unsubscribe[] = [];
  protected readonly channel: CopyChannel;
  protected disposed = false;

  constructor(protected readonly options: ClassroomOptions) {
    this.channel = new CopyChannel(options.roomId, options.client);
    for (const name of [ROOM_MAPS.classroom, ROOM_MAPS.interview]) {
      const map = options.roomDoc.getMap<unknown>(name);
      const observer = (_event: Y.YMapEvent<unknown>, transaction: Y.Transaction): void => {
        if (!this.disposed) {
          this.changed(transaction.local);
        }
      };
      map.observe(observer);
      this.unsubscribes.push(() => {
        map.unobserve(observer);
      });
    }
    this.unsubscribes.push(
      options.client.onMessage.on((message) => {
        if (message.docId === options.roomId && !this.disposed) {
          this.receive(message);
        }
      }),
      this.channel.onDidChange.on(() => {
        this.onDidChange.emit(undefined);
      }),
    );
  }

  get userId(): string {
    return this.options.userId;
  }

  get isHost(): boolean {
    return this.options.userId === this.options.hostUserId;
  }

  state(): ClassroomState | null {
    return readClassroom(this.options.roomDoc);
  }

  interview(): InterviewState | null {
    return readInterview(this.options.roomDoc);
  }

  raisedHands(): [string, number][] {
    return Object.entries(this.state()?.hands ?? {}).sort(([, left], [, right]) => left - right);
  }

  handRaised(userId: string = this.options.userId): boolean {
    return this.state()?.hands[userId] !== undefined;
  }

  exercise(): Exercise | null {
    return this.state()?.exercise ?? null;
  }

  notes(copyId: string): CopyNote[] {
    const doc = this.channel.doc(copyId);
    return doc === null ? [] : readCopyNotes(doc);
  }

  addNote(copyId: string, line: number, body: string): boolean {
    const doc = this.channel.doc(copyId);
    if (doc === null) {
      return false;
    }
    return addCopyNote(doc, {
      id: this.newId(),
      line,
      body,
      name: this.displayName(),
      authorId: this.options.userId,
      at: this.now(),
    });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.channel.dispose();
    this.onDidChange.clear();
  }

  protected now(): number {
    return (this.options.now ?? Date.now)();
  }

  protected newId(): string {
    return (this.options.newId ?? (() => randomId()))();
  }

  protected abstract displayName(): string;

  protected changed(_local: boolean): void {
    this.onDidChange.emit(undefined);
  }

  protected abstract receive(message: ReceivedMessage): void;
}

export interface HostClassroomOptions extends ClassroomOptions {
  readonly displayName: string;
}

export class HostClassroom extends RoomClassroom {
  private current: ClassroomState | null = null;
  private currentInterview: InterviewState | null = null;
  private readonly docs = new Map<string, Y.Doc>();
  private files: readonly ExerciseFile[] = [];

  constructor(private readonly host: HostClassroomOptions) {
    super(host);
    writeClassroom(host.roomDoc, null);
    writeInterview(host.roomDoc, null);
    this.unsubscribes.push(
      host.client.onMessage.on((message) => {
        if (message.docId === host.roomId && message.type === 'sync-step1') {
          this.channel.resync(message.from);
        }
      }),
    );
  }

  override state(): ClassroomState | null {
    return this.current;
  }

  override interview(): InterviewState | null {
    return this.currentInterview;
  }

  start(): ClassroomState {
    this.current ??= { hands: {}, exercise: null };
    this.write();
    return this.current;
  }

  stop(): void {
    this.endExercise();
    this.current = null;
    this.write();
  }

  lowerHand(userId: string): void {
    if (this.current?.hands[userId] === undefined) {
      return;
    }
    const hands = Object.fromEntries(
      Object.entries(this.current.hands).filter(([id]) => id !== userId),
    );
    this.current = { ...this.current, hands };
    this.write();
  }

  startExercise(
    name: string,
    files: readonly ExerciseFile[],
    students: readonly string[],
  ): Exercise {
    const state = this.current;
    if (state === null) {
      throw new Error('Turn on classroom mode first.');
    }
    if (files.length === 0 || files.length > MAX_EXERCISE_FILES) {
      throw new Error(`Choose between 1 and ${String(MAX_EXERCISE_FILES)} files.`);
    }
    this.endExercise();
    const exercise: Exercise = {
      id: this.newId(),
      name: name.trim().slice(0, 80),
      paths: files.map((file) => file.path),
      startedAt: this.now(),
      collectedAt: null,
      copies: {},
    };
    this.current = { ...state, exercise };
    this.files = files;
    for (const student of students
      .filter((id) => id !== this.options.hostUserId)
      .slice(0, MAX_STUDENTS)) {
      this.assignCopies(student);
    }
    this.write();
    return this.current.exercise ?? exercise;
  }

  assign(student: string): boolean {
    const exercise = this.current?.exercise;
    if (exercise === undefined || exercise === null || exercise.copies[student] !== undefined) {
      return false;
    }
    if (
      Object.keys(exercise.copies).length >= MAX_STUDENTS ||
      student === this.options.hostUserId
    ) {
      return false;
    }
    this.assignCopies(student);
    this.write();
    return true;
  }

  students(): string[] {
    return Object.keys(this.current?.exercise?.copies ?? {});
  }

  copyDoc(student: string, path: string): Y.Doc | null {
    const copyId = this.current?.exercise?.copies[student]?.[path];
    return copyId === undefined ? null : (this.docs.get(copyId) ?? null);
  }

  copyIdOf(student: string, path: string): string | null {
    return this.current?.exercise?.copies[student]?.[path] ?? null;
  }

  collect(): Map<string, Map<string, string>> {
    const exercise = this.current?.exercise;
    if (exercise === undefined || exercise === null) {
      throw new Error('There is no exercise to collect.');
    }
    const collected = new Map<string, Map<string, string>>();
    for (const [student, copies] of Object.entries(exercise.copies)) {
      const files = new Map<string, string>();
      for (const [path, copyId] of Object.entries(copies)) {
        const doc = this.docs.get(copyId);
        if (doc !== undefined) {
          files.set(path, copyText(doc).toJSON());
        }
      }
      collected.set(student, files);
    }
    if (this.current !== null) {
      this.current = { ...this.current, exercise: { ...exercise, collectedAt: this.now() } };
      this.write();
    }
    return collected;
  }

  endExercise(): void {
    for (const copyId of this.docs.keys()) {
      this.channel.remove(copyId);
    }
    for (const doc of this.docs.values()) {
      doc.destroy();
    }
    this.docs.clear();
    this.files = [];
    if (this.current?.exercise !== undefined && this.current.exercise !== null) {
      this.current = { ...this.current, exercise: null };
      this.write();
    }
  }

  startInterview(durationMs: number | null): InterviewState {
    this.currentInterview = { startedAt: this.now(), durationMs, endedAt: null };
    this.write();
    return this.currentInterview;
  }

  endInterview(): InterviewState | null {
    const interview = this.currentInterview;
    if (interview === null) {
      return null;
    }
    this.currentInterview = { ...interview, endedAt: interview.endedAt ?? this.now() };
    this.write();
    return this.currentInterview;
  }

  clearInterview(): void {
    this.currentInterview = null;
    this.write();
  }

  override dispose(): void {
    for (const doc of this.docs.values()) {
      doc.destroy();
    }
    this.docs.clear();
    super.dispose();
  }

  protected displayName(): string {
    return this.host.displayName;
  }

  protected override changed(local: boolean): void {
    if (!local) {
      this.write();
      return;
    }
    super.changed(local);
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'hand' || this.current === null) {
      return;
    }
    const payload = decodeFilePayload('hand', message.payload);
    if (payload === null || message.from === this.options.hostUserId) {
      return;
    }
    if (this.options.client.roleOf(message.from) === null) {
      return;
    }
    if (!payload.raised) {
      this.lowerHand(message.from);
      return;
    }
    if (this.current.hands[message.from] !== undefined) {
      return;
    }
    if (Object.keys(this.current.hands).length >= MAX_STUDENTS) {
      return;
    }
    this.current = {
      ...this.current,
      hands: { ...this.current.hands, [message.from]: this.now() },
    };
    this.write();
  }

  private assignCopies(student: string): void {
    const state = this.current;
    const exercise = state?.exercise;
    if (state === null || exercise === undefined || exercise === null) {
      return;
    }
    const copies: Record<string, string> = {};
    for (const file of this.files) {
      const copyId = this.newId();
      const doc = newCopyDoc(file.content);
      this.docs.set(copyId, doc);
      this.channel.add(copyId, doc, student);
      copies[file.path] = copyId;
    }
    this.current = {
      ...state,
      exercise: { ...exercise, copies: { ...exercise.copies, [student]: copies } },
    };
  }

  private write(): void {
    if (this.disposed) {
      return;
    }
    writeClassroom(this.options.roomDoc, this.current);
    writeInterview(this.options.roomDoc, this.currentInterview);
    this.onDidChange.emit(undefined);
  }
}

export class GuestClassroom extends RoomClassroom {
  private readonly docs = new Map<string, Y.Doc>();

  constructor(
    options: ClassroomOptions,
    private readonly name: string,
  ) {
    super(options);
    this.refresh();
  }

  raiseHand(raised: boolean): void {
    this.options.client.send(
      'hand',
      this.options.roomId,
      encodeFilePayload('hand', { raised }),
      this.options.hostUserId,
    );
  }

  myCopies(): Map<string, string> {
    return new Map(Object.entries(this.exercise()?.copies[this.options.userId] ?? {}));
  }

  copyDoc(path: string): Y.Doc | null {
    const copyId = this.myCopies().get(path);
    return copyId === undefined ? null : (this.docs.get(copyId) ?? null);
  }

  copyIdOf(path: string): string | null {
    return this.myCopies().get(path) ?? null;
  }

  resync(): void {
    this.channel.resync(this.options.hostUserId);
  }

  override dispose(): void {
    for (const doc of this.docs.values()) {
      doc.destroy();
    }
    this.docs.clear();
    super.dispose();
  }

  protected displayName(): string {
    return this.name;
  }

  protected override changed(local: boolean): void {
    this.refresh();
    super.changed(local);
  }

  protected receive(_message: ReceivedMessage): void {
    return;
  }

  private refresh(): void {
    const wanted = new Set(this.myCopies().values());
    for (const [copyId, doc] of this.docs) {
      if (!wanted.has(copyId)) {
        this.channel.remove(copyId);
        doc.destroy();
        this.docs.delete(copyId);
      }
    }
    for (const copyId of wanted) {
      if (!this.docs.has(copyId)) {
        const doc = new Y.Doc();
        this.docs.set(copyId, doc);
        this.channel.add(copyId, doc, this.options.hostUserId);
      }
    }
  }
}
