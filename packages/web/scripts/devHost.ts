import { writeFileSync } from 'node:fs';
import { encodeRoomKey } from '@coedit/protocol';
import { createLogger } from '@coedit/server/logger';
import { createRelayServer } from '@coedit/server/relayServer';
import { hostRoom } from '../test/support.js';

const port = 8787;
const serverUrl = `http://127.0.0.1:${String(port)}`;
const server = await createRelayServer(
  {
    maxParticipants: 10,
    maxMessageBytes: 4_194_304,
    publicUrl: serverUrl,
    trustProxy: false,
    extensionId: 'test.coedit',
    maxRooms: 20,
    webClientDir: new URL('../dist', import.meta.url).pathname,
  },
  createLogger(() => undefined),
);
await new Promise<void>((resolve) => server.http.listen(port, '127.0.0.1', resolve));
const room = await hostRoom({ serverUrl, server, close: () => server.close() }, [
  {
    path: 'src/app.ts',
    content: 'export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n',
  },
  { path: 'README.md', content: '# Demo\n\nShared from a headless host.\n' },
  { path: '.env', entry: { protected: true } },
]);
const link = `${serverUrl}/w/${room.invite.roomId}?i=${room.invite.inviteToken}#k=${encodeRoomKey(room.invite.key)}`;
writeFileSync(process.argv[2] ?? 'link.txt', link);
setInterval(() => {
  writeFileSync(`${process.argv[2] ?? 'link.txt'}.app`, room.text('src/app.ts').toJSON());
}, 300);
