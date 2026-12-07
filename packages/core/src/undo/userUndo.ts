import * as Y from 'yjs';
import { LOCAL_ORIGIN } from '../origins.js';

export const UNDO_CAPTURE_MS = 500;

export class UserUndo {
  private readonly manager: Y.UndoManager;

  constructor(text: Y.Text, captureTimeout = UNDO_CAPTURE_MS) {
    this.manager = new Y.UndoManager(text, {
      trackedOrigins: new Set([LOCAL_ORIGIN]),
      captureTimeout,
    });
  }

  get canUndo(): boolean {
    return this.manager.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.manager.redoStack.length > 0;
  }

  undo(): boolean {
    return this.manager.undo() !== null;
  }

  redo(): boolean {
    return this.manager.redo() !== null;
  }

  stopCapturing(): void {
    this.manager.stopCapturing();
  }

  isOwnChange(origin: unknown): boolean {
    return origin === this.manager;
  }

  dispose(): void {
    this.manager.destroy();
  }
}
