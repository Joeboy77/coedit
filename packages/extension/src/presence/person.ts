import type { GitHubAccount, Role } from '@coedit/protocol';
import { qualityOf, type ConnectionQuality } from '../session/connectionQuality.js';
import { NAME_LABEL_MS } from './remoteMarks.js';

const QUALITY_TEXT: Readonly<Record<Exclude<ConnectionQuality, 'good'>, string>> = {
  fair: 'fair connection',
  poor: 'slow connection',
};

export type PersonRole = Role;

export interface Person {
  readonly userId: string;
  readonly name: string;
  readonly colorIndex: number;
  readonly role: PersonRole;
  readonly isSelf: boolean;
  readonly filePath: string | null;
  readonly typing: boolean;
  readonly github: GitHubAccount | null;
  readonly rttMs: number | null;
  readonly canRun: boolean;
  readonly canType: boolean;
  readonly canDebug: boolean;
  readonly isAi: boolean;
  readonly suggesting: boolean;
  readonly handRaised: boolean;
  readonly followedByYou: boolean;
  readonly followsYou: boolean;
}

export function contextValueOf(person: Person): string {
  if (person.isSelf) {
    return 'coedit.self';
  }
  if (person.isAi) {
    return 'coedit.ai';
  }
  const role = person.suggesting ? 'suggester' : person.role;
  return `coedit.participant.${role}${person.canRun ? '.runner' : ''}${person.canType ? '.terminal' : ''}${person.canDebug ? '.debugger' : ''}`;
}

export function isTyping(typingAt: number | null, now: number): boolean {
  return typingAt !== null && now - typingAt < NAME_LABEL_MS;
}

export function describePerson(person: Person): string {
  const parts: string[] = [];
  if (person.isSelf) {
    parts.push('you');
  }
  if (person.github !== null) {
    parts.push(`✓ ${person.github.login}`);
  }
  if (person.isAi) {
    parts.push('AI, run by the host');
  } else if (person.suggesting) {
    parts.push('suggesting');
  } else if (person.role !== 'editor') {
    parts.push(person.role);
  }
  if (person.handRaised) {
    parts.push('✋ hand raised');
  }
  if (person.canRun && person.role !== 'host') {
    parts.push('can run');
  }
  if (person.canType && person.role !== 'host') {
    parts.push('can use terminal');
  }
  if (person.canDebug && person.role !== 'host') {
    parts.push('can debug');
  }
  if (!person.isSelf) {
    parts.push(person.filePath === null ? 'elsewhere' : `in ${person.filePath}`);
  }
  if (person.followedByYou) {
    parts.push('you follow');
  }
  if (person.followsYou) {
    parts.push('follows you');
  }
  if (person.typing) {
    parts.push('typing');
  }
  if (person.rttMs !== null) {
    const quality = qualityOf(person.rttMs);
    parts.push(
      `${String(Math.round(person.rttMs))} ms${quality === 'good' ? '' : `, ${QUALITY_TEXT[quality]}`}`,
    );
  }
  return parts.join(' · ');
}
