import { describe, expect, it } from 'vitest';
import { buildSharedTree } from '../../src/ui/sharedTree.js';
import { sessionRows, type SessionSnapshot } from '../../src/ui/sessionRows.js';

const host: SessionSnapshot = {
  role: 'host',
  label: 'CoEdit',
  link: 'connected',
  people: 2,
  invite: { expiresAt: 3 * 24 * 60 * 60_000 },
  keepAlive: false,
  recording: true,
  ports: [{ port: 3000, label: 'web' }],
  now: 0,
};

describe('sessionRows', () => {
  it('gives the host the invite link, settings, ports and actions', () => {
    const rows = sessionRows(host);
    expect(rows.map((row) => row.id)).toEqual([
      'status',
      'invite',
      'keepAlive',
      'restriction',
      'suggestMode',
      'suggestions',
      'recording',
      'ports',
      'history',
      'end',
    ]);
    expect(rows[0]).toMatchObject({ label: 'Hosting CoEdit', description: 'connected · 2 people' });
    expect(rows[1]).toMatchObject({
      label: 'Copy invite link',
      description: 'expires in 3 days',
      command: 'coedit.copyInviteLink',
    });
    expect(rows[2]?.label).toBe('Room ends when you leave');
    expect(rows[3]).toMatchObject({
      label: 'Anyone with the link can ask to join',
      command: 'coedit.restrictJoining',
    });
    expect(rows[4]).toMatchObject({
      label: 'Editors change files directly',
      command: 'coedit.toggleSuggestEveryone',
    });
    expect(rows[5]).toMatchObject({ label: 'Suggestions', description: 'none waiting' });
    expect(rows[6]?.label).toBe('Recording session history');
    expect(rows[7]?.children?.map((row) => row.label)).toEqual([
      'web (port 3000)',
      'Share a port…',
    ]);
  });

  it('offers a new link when the last one expired, and reflects keep-alive and recording', () => {
    const rows = sessionRows({
      ...host,
      invite: null,
      keepAlive: true,
      restriction: { githubLogins: ['ada'], emailDomains: ['example.com'] },
      recording: false,
      people: 1,
      ports: [],
      suggestEveryone: true,
      openSuggestions: 2,
    });
    expect(rows[0]?.description).toBe('connected · 1 person');
    expect(rows[1]).toMatchObject({
      label: 'Make a new invite link',
      command: 'coedit.newInviteLink',
    });
    expect(rows[2]?.label).toBe('Room stays open when you leave');
    expect(rows[3]?.label).toBe('Only ada, @example.com can ask to join');
    expect(rows[4]?.label).toBe('Guests suggest changes for you to accept');
    expect(rows[5]?.description).toBe('2 waiting');
    expect(rows[6]?.label).toBe('Not recording history');
    expect(rows[7]?.description).toBe('none');
  });

  it('shows a guest their role, the recording and the ports they can open', () => {
    const rows = sessionRows({
      role: 'guest',
      label: "Ama's session",
      link: 'host_away',
      people: 3,
      guestRole: 'editor',
      recording: true,
      ports: [
        { port: 3000, label: '' },
        { port: 8080, label: 'api', localPort: 8081 },
      ],
      now: 0,
    });
    expect(rows.map((row) => row.id)).toEqual(['status', 'recording', 'ports', 'leave']);
    expect(rows[0]?.description).toBe('editor · host away, read-only · 3 people');
    expect(rows[2]?.children).toEqual([
      expect.objectContaining({ label: 'Port 3000', description: 'click to open', args: [3000] }),
      expect.objectContaining({ label: 'api (port 8080)', description: 'open at localhost:8081' }),
    ]);
    const quiet = sessionRows({
      role: 'guest',
      label: 'x',
      link: 'reconnecting',
      people: 1,
      recording: false,
      ports: [],
      now: 0,
    });
    expect(quiet.map((row) => row.id)).toEqual(['status', 'history', 'ports', 'leave']);
    expect(quiet[0]?.description).toBe('viewer · reconnecting… · 1 person');
    const suggesting = sessionRows({
      role: 'guest',
      label: 'x',
      link: 'connected',
      people: 2,
      guestRole: 'suggesting',
      openSuggestions: 1,
      recording: false,
      ports: [],
      now: 0,
    });
    expect(suggesting.map((row) => row.id)).toEqual([
      'status',
      'suggestions',
      'history',
      'ports',
      'leave',
    ]);
    expect(suggesting[0]?.description).toBe('suggesting · connected · 2 people');
    expect(suggesting[1]).toMatchObject({
      description: '1 waiting',
      command: 'coedit.reviewSuggestions',
    });
  });
});

describe('buildSharedTree', () => {
  it('nests files under their folders, folders first, and keeps protected entries', () => {
    const tree = buildSharedTree([
      { path: 'src/b.ts', kind: 'text', protected: false },
      { path: 'README.md', kind: 'text', protected: false },
      { path: 'src', kind: 'dir', protected: false },
      { path: 'src/a.ts', kind: 'text', protected: false },
      { path: '.env', kind: 'binary', protected: true },
      { path: 'deep/nested/x.ts', kind: 'text', protected: false },
      { path: 'src/a.ts', kind: 'text', protected: false },
    ]);
    expect(tree.map((node) => node.name)).toEqual(['deep', 'src', '.env', 'README.md']);
    expect(tree[1]?.children.map((node) => node.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(tree[0]?.children[0]?.children[0]?.path).toBe('deep/nested/x.ts');
    expect(tree[2]?.protected).toBe(true);
    expect(buildSharedTree([])).toEqual([]);
  });
});
