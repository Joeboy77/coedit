import type { Role } from '@coedit/protocol';
import { NAME_LABEL_MS } from './remoteMarks.js';

export type PersonRole = Role;

export interface Person {
  readonly userId: string;
  readonly name: string;
  readonly colorIndex: number;
  readonly role: PersonRole;
  readonly isSelf: boolean;
  readonly inSharedFile: boolean;
  readonly typing: boolean;
}

export function isTyping(typingAt: number | null, now: number): boolean {
  return typingAt !== null && now - typingAt < NAME_LABEL_MS;
}

export function describePerson(person: Person): string {
  const parts: string[] = [];
  if (person.isSelf) {
    parts.push('you');
  }
  if (person.role !== 'editor') {
    parts.push(person.role);
  }
  if (!person.isSelf) {
    parts.push(person.inSharedFile ? 'in the shared file' : 'elsewhere');
  }
  if (person.typing) {
    parts.push('typing');
  }
  return parts.join(' · ');
}
