import type { SharedPort } from '@coedit/core';

export function parsePort(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d{1,5}$/.test(trimmed)) {
    return null;
  }
  const port = Number(trimmed);
  return port >= 1 && port <= 65_535 ? port : null;
}

export function portLabel(shared: SharedPort): string {
  return shared.label === ''
    ? `Port ${String(shared.port)}`
    : `${shared.label} (port ${String(shared.port)})`;
}

export function localAddress(localPort: number): string {
  return `http://localhost:${String(localPort)}`;
}
