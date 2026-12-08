import qrcode from 'qrcode-generator';

const QUIET_ZONE = 4;

export function qrSvg(text: string): string {
  const code = qrcode(0, 'M');
  code.addData(text, 'Byte');
  code.make();
  const count = code.getModuleCount();
  const size = count + QUIET_ZONE * 2;
  const cells: string[] = [];
  for (let row = 0; row < count; row += 1) {
    for (let column = 0; column < count; column += 1) {
      if (code.isDark(row, column)) {
        cells.push(`M${String(column + QUIET_ZONE)} ${String(row + QUIET_ZONE)}h1v1h-1z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(size)} ${String(size)}" shape-rendering="crispEdges" role="img" aria-label="Invite link QR code"><rect width="${String(size)}" height="${String(size)}" fill="#ffffff"/><path fill="#000000" d="${cells.join('')}"/></svg>`;
}

export function inviteQrHtml(link: string, nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource}; style-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); display: flex; flex-direction: column; align-items: center; padding: 24px; }
.code { width: min(360px, 80vw); }
.code svg { width: 100%; height: auto; display: block; }
p { max-width: 420px; text-align: center; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<h2>Scan to join</h2>
<div class="code">${qrSvg(link)}</div>
<p>Anyone who scans this code gets the invite link. You still approve every person before they can join. Close this tab before sharing your screen.</p>
</body>
</html>`;
}
