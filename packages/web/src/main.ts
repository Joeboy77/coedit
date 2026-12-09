import { initCrypto } from '@coedit/protocol';
import { config } from 'zod';
import { WebApp } from './app.js';
import { parseWebInvite } from './webInvite.js';

config({ jitless: true });

async function start(root: HTMLElement): Promise<void> {
  await initCrypto();
  const invite = parseWebInvite(window.location);
  if (invite === null) {
    root.textContent = 'This invite link is incomplete. Ask the host to send it again.';
    return;
  }
  new WebApp(root, invite).showJoin();
}

const root = document.getElementById('app');
if (root !== null) {
  start(root).catch(() => {
    root.textContent =
      'This browser cannot run CoEdit. Try a current version of Chrome, Edge, Firefox or Safari.';
  });
}
