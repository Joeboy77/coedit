import type { LinkState } from '../session/connectionStatus.js';
import type { RoomRestriction } from '@coedit/protocol';
import { timeLeft } from './inviteText.js';
import { restrictionSummary } from './restrictionText.js';

export interface SessionRow {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly icon: string;
  readonly command?: string;
  readonly args?: readonly unknown[];
  readonly tooltip?: string;
  readonly contextValue?: string;
  readonly children?: readonly SessionRow[];
}

export interface PortSnapshot {
  readonly port: number;
  readonly label: string;
  readonly localPort?: number;
}

export interface SessionSnapshot {
  readonly role: 'host' | 'guest';
  readonly label: string;
  readonly link: LinkState;
  readonly people: number;
  readonly guestRole?: 'editor' | 'viewer' | 'suggesting';
  readonly suggestEveryone?: boolean;
  readonly openSuggestions?: number;
  readonly invite?: { readonly expiresAt: number | null } | null;
  readonly keepAlive?: boolean;
  readonly restriction?: RoomRestriction | null;
  readonly recording: boolean;
  readonly ports: readonly PortSnapshot[];
  readonly now: number;
}

const LINK_TEXT: Readonly<Record<LinkState, string>> = {
  connected: 'connected',
  reconnecting: 'reconnecting…',
  host_away: 'host away, read-only',
};

function peopleText(count: number): string {
  return `${String(count)} ${count === 1 ? 'person' : 'people'}`;
}

function portName(port: PortSnapshot): string {
  return port.label === ''
    ? `Port ${String(port.port)}`
    : `${port.label} (port ${String(port.port)})`;
}

function suggestionsRow(count: number): SessionRow {
  return {
    id: 'suggestions',
    label: 'Suggestions',
    description: count === 0 ? 'none waiting' : `${String(count)} waiting`,
    icon: 'git-pull-request-draft',
    command: 'coedit.reviewSuggestions',
  };
}

export function sessionRows(snapshot: SessionSnapshot): SessionRow[] {
  const status = `${LINK_TEXT[snapshot.link]} · ${peopleText(snapshot.people)}`;
  if (snapshot.role === 'host') {
    const invite = snapshot.invite ?? null;
    return [
      { id: 'status', label: `Hosting ${snapshot.label}`, description: status, icon: 'broadcast' },
      invite === null
        ? {
            id: 'invite',
            label: 'Make a new invite link',
            description: 'the last one expired or was revoked',
            icon: 'link',
            command: 'coedit.newInviteLink',
            contextValue: 'coedit.session.invite',
          }
        : {
            id: 'invite',
            label: 'Copy invite link',
            description: timeLeft(invite.expiresAt, snapshot.now),
            icon: 'link',
            command: 'coedit.copyInviteLink',
            tooltip:
              'Copy the link to send to people you want to invite. You approve everyone who joins.',
            contextValue: 'coedit.session.invite',
          },
      {
        id: 'keepAlive',
        label:
          snapshot.keepAlive === true
            ? 'Room stays open when you leave'
            : 'Room ends when you leave',
        description: 'click to change',
        icon: snapshot.keepAlive === true ? 'pinned' : 'pin',
        command: 'coedit.toggleKeepAlive',
      },
      {
        id: 'restriction',
        label: restrictionSummary(snapshot.restriction ?? null),
        description: 'click to change',
        icon: (snapshot.restriction ?? null) === null ? 'unlock' : 'shield',
        command: 'coedit.restrictJoining',
      },
      {
        id: 'suggestMode',
        label:
          snapshot.suggestEveryone === true
            ? 'Guests suggest changes for you to accept'
            : 'Editors change files directly',
        description: 'click to change',
        icon: snapshot.suggestEveryone === true ? 'git-pull-request-draft' : 'edit',
        command: 'coedit.toggleSuggestEveryone',
      },
      suggestionsRow(snapshot.openSuggestions ?? 0),
      {
        id: 'recording',
        label: snapshot.recording ? 'Recording session history' : 'Not recording history',
        description: 'click to change',
        icon: snapshot.recording ? 'record' : 'circle-outline',
        command: 'coedit.toggleRecording',
      },
      {
        id: 'ports',
        label: 'Shared ports',
        description: snapshot.ports.length === 0 ? 'none' : String(snapshot.ports.length),
        icon: 'plug',
        children: [
          ...snapshot.ports.map((port) => ({
            id: `port-${String(port.port)}`,
            label: portName(port),
            description: 'click to stop sharing',
            icon: 'globe',
            command: 'coedit.stopSharingPort',
          })),
          { id: 'port-add', label: 'Share a port…', icon: 'add', command: 'coedit.sharePort' },
        ],
      },
      { id: 'history', label: 'Session history', icon: 'history', command: 'coedit.openHistory' },
      { id: 'end', label: 'End session', icon: 'debug-stop', command: 'coedit.endSession' },
    ];
  }
  return [
    {
      id: 'status',
      label: `Joined ${snapshot.label}`,
      description: `${snapshot.guestRole ?? 'viewer'} · ${status}`,
      icon: 'broadcast',
    },
    ...((snapshot.openSuggestions ?? 0) > 0 || snapshot.guestRole === 'suggesting'
      ? [suggestionsRow(snapshot.openSuggestions ?? 0)]
      : []),
    ...(snapshot.recording
      ? [
          {
            id: 'recording',
            label: 'The host is recording this session',
            description: 'click to see the history',
            icon: 'record',
            command: 'coedit.openHistory',
          },
        ]
      : [
          {
            id: 'history',
            label: 'Session history',
            icon: 'history',
            command: 'coedit.openHistory',
          },
        ]),
    {
      id: 'ports',
      label: 'Shared ports',
      description: snapshot.ports.length === 0 ? 'none' : String(snapshot.ports.length),
      icon: 'plug',
      children: snapshot.ports.map((port) => ({
        id: `port-${String(port.port)}`,
        label: portName(port),
        description:
          port.localPort === undefined
            ? 'click to open'
            : `open at localhost:${String(port.localPort)}`,
        icon: 'globe',
        command: 'coedit.openSharedPort',
        args: [port.port],
      })),
    },
    { id: 'leave', label: 'Leave session', icon: 'sign-out', command: 'coedit.leaveSession' },
  ];
}
