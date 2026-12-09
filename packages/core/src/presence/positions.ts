import { relativePositionSchema, type RelativePositionJson } from './presenceState.js';
import * as Y from 'yjs';

export function toRelativePosition(text: Y.Text, index: number, assoc = 0): RelativePositionJson {
  const clamped = Math.max(0, Math.min(index, text.length));
  const json: unknown = Y.relativePositionToJSON(
    Y.createRelativePositionFromTypeIndex(text, clamped, assoc),
  );
  return relativePositionSchema.parse(json);
}

export function toAbsoluteIndex(text: Y.Text, position: RelativePositionJson): number | null {
  const doc = text.doc;
  if (doc === null) {
    return null;
  }
  const absolute = Y.createAbsolutePositionFromRelativePosition(
    Y.createRelativePositionFromJSON(position),
    doc,
  );
  return absolute?.type === text ? absolute.index : null;
}
