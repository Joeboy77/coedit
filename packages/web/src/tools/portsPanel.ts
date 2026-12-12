import type { Unsubscribe } from '@coedit/core';
import { randomId } from '@coedit/protocol';
import { button, el } from '../dom.js';
import { PortWindows } from '../ports/portBridge.js';
import type { ToolContext, ToolPanel } from './toolPanel.js';
import { portLabel, portPageUrl } from './toolText.js';

export class PortsPanel implements ToolPanel {
  readonly id = 'ports';
  readonly label = 'Ports';
  readonly element = el('section', { className: 'tool ports' });
  private readonly notice = el('p', { className: 'note' });
  private readonly list = el('ul', { className: 'port-list' });
  private readonly error = el('p', { className: 'error' });
  private readonly windows: PortWindows | null;
  private readonly stops: Unsubscribe[] = [];

  constructor(private readonly context: ToolContext) {
    const origin = context.portsOrigin;
    this.windows =
      origin === null
        ? null
        : new PortWindows(context.guest.ports, origin, {
            open: (url) => window.open(url, '_blank'),
            addEventListener: (type, listener) => {
              window.addEventListener(type, listener);
            },
            removeEventListener: (type, listener) => {
              window.removeEventListener(type, listener);
            },
          });
    this.element.append(this.notice, this.list, this.error);
    this.stops.push(
      context.guest.ports.onDidChange.on(() => {
        this.render();
      }),
    );
  }

  badge(): string | null {
    const count = this.context.guest.ports.shared().length;
    return count === 0 ? null : String(count);
  }

  render(): void {
    const { guest, portsOrigin } = this.context;
    const shared = guest.ports.shared();
    this.notice.textContent =
      shared.length === 0
        ? 'The host is not sharing any ports.'
        : portsOrigin === null
          ? 'This CoEdit server does not open forwarded ports in the browser. Join from VS Code to open them.'
          : 'Each port opens in its own window. Requests go to the host’s computer through this session, encrypted.';
    this.list.replaceChildren(
      ...shared.map((port) => {
        const item = el('li', {}, el('span', { text: portLabel(port) }));
        if (portsOrigin !== null) {
          item.append(
            button(
              'Open',
              () => {
                this.error.textContent =
                  this.windows?.open(port.port, portPageUrl(portsOrigin, port.port, randomId())) ===
                  true
                    ? ''
                    : 'The browser blocked the new window. Allow pop-ups for this page and try again.';
              },
              'button primary',
            ),
          );
        }
        return item;
      }),
    );
  }

  dispose(): void {
    for (const stop of this.stops.splice(0)) {
      stop();
    }
    this.windows?.dispose();
  }
}
