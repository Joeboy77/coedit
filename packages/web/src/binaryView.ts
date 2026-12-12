import { toBase64 } from '@coedit/core';
import { button, el } from './dom.js';

const IMAGES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
};

export function imageType(path: string): string | null {
  const extension = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
  return extension === undefined ? null : (IMAGES[extension] ?? null);
}

export function sizeText(bytes: number): string {
  if (bytes < 1_024) {
    return `${String(bytes)} bytes`;
  }
  return bytes < 1_024 * 1_024
    ? `${String(Math.round(bytes / 1_024))} KB`
    : `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}

function download(name: string, bytes: Uint8Array<ArrayBuffer>): void {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const link = el('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 10_000);
}

export function binaryView(path: string, content: Uint8Array): HTMLElement {
  const bytes = new Uint8Array(content);
  const name = path.slice(path.lastIndexOf('/') + 1);
  const view = el(
    'div',
    { className: 'binary-view' },
    el(
      'p',
      {},
      el('span', { className: 'meta', text: sizeText(bytes.length) }),
      ' ',
      button('Download', () => {
        download(name, bytes);
      }),
    ),
  );
  const type = imageType(path);
  if (type !== null) {
    const image = el('img');
    image.alt = name;
    image.src = `data:${type};base64,${toBase64(bytes)}`;
    view.append(image);
  }
  return view;
}
