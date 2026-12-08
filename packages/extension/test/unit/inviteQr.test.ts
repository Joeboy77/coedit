import qrcode from 'qrcode-generator';
import { describe, expect, it } from 'vitest';
import { inviteQrHtml, qrSvg } from '../../src/ui/inviteQr.js';

const LINK = 'https://coedit-relay.onrender.com/join?room=abc&invite=def#k=secretKey';

function darkCells(svg: string): number {
  return (svg.match(/h1v1h-1z/g) ?? []).length;
}

describe('invite QR code', () => {
  it('draw one square per dark module', () => {
    const code = qrcode(0, 'M');
    code.addData(LINK, 'Byte');
    code.make();
    let dark = 0;
    for (let row = 0; row < code.getModuleCount(); row += 1) {
      for (let column = 0; column < code.getModuleCount(); column += 1) {
        dark += code.isDark(row, column) ? 1 : 0;
      }
    }
    const svg = qrSvg(LINK);
    expect(darkCells(svg)).toBe(dark);
    const size = code.getModuleCount() + 8;
    expect(svg).toContain(`viewBox="0 0 ${String(size)} ${String(size)}"`);
  });

  it('build a page with no scripts and the approval reminder', () => {
    const html = inviteQrHtml(LINK, 'n0nce', 'vscode-resource:');
    expect(html).not.toContain('<script');
    expect(html).toContain("style-src 'nonce-n0nce'");
    expect(html).toContain('You still approve every person');
    expect(html).not.toContain(LINK);
  });
});
