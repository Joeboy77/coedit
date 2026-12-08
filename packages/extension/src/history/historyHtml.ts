import type { Contribution, HistoryFile } from '@coedit/core';

export interface HistoryPerson {
  readonly userId: string;
  readonly name: string;
  readonly color: string;
}

export interface HistoryView {
  readonly title: string;
  readonly files: readonly HistoryFile[];
  readonly people: readonly HistoryPerson[];
  readonly contributions: readonly Contribution[];
}

export function participantColorVariable(colorIndex: number): string {
  return `var(--vscode-coedit-participant${String(colorIndex + 1)})`;
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function historyHtml(view: HistoryView, nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 16px 24px; }
h1 { font-size: 1.3em; font-weight: 600; margin: 16px 0 4px; }
.sub { color: var(--vscode-descriptionForeground); margin: 0 0 16px; }
.controls { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; }
select { background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground); border: 1px solid var(--vscode-dropdown-border); padding: 2px 6px; }
input[type=range] { flex: 1; min-width: 200px; }
.when { color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; min-width: 16em; }
pre { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); padding: 12px; overflow: auto; max-height: 60vh; white-space: pre; }
pre span { border-bottom: 2px solid transparent; }
.legend { display: flex; gap: 16px; flex-wrap: wrap; margin: 8px 0 16px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; vertical-align: middle; }
table { border-collapse: collapse; margin-top: 8px; }
th, td { text-align: left; padding: 4px 12px 4px 0; font-variant-numeric: tabular-nums; }
th { color: var(--vscode-descriptionForeground); font-weight: 600; }
td.num, th.num { text-align: right; }
.empty { color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<h1 id="title"></h1>
<p class="sub" id="summary"></p>
<div class="controls">
<label for="file">File</label><select id="file"></select>
<input id="step" type="range" min="0" value="0" aria-label="Point in time">
<span class="when" id="when"></span>
</div>
<div class="legend" id="legend"></div>
<pre id="text"></pre>
<h2>Contributions</h2>
<table id="contributions"></table>
<script nonce="${nonce}">
const view = ${scriptJson(view)};
const vscode = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const colors = new Map(view.people.map((person) => [person.userId, person]));
byId('title').textContent = view.title;
const edits = view.files.reduce((total, file) => total + Math.max(0, file.steps.length - 1), 0);
byId('summary').textContent = view.files.length === 0
  ? 'Nothing was recorded yet.'
  : edits + ' changes in ' + view.files.length + (view.files.length === 1 ? ' file' : ' files') + '.';
const select = byId('file');
for (const file of view.files) {
  const option = document.createElement('option');
  option.value = file.docId;
  option.textContent = file.path;
  select.append(option);
}
const legend = byId('legend');
const original = document.createElement('span');
original.textContent = 'Original text';
legend.append(original);
for (const person of view.people) {
  const entry = document.createElement('span');
  const swatch = document.createElement('span');
  swatch.className = 'swatch';
  swatch.style.background = person.color;
  entry.append(swatch, document.createTextNode(person.name));
  legend.append(entry);
}
const slider = byId('step');
const currentFile = () => view.files.find((file) => file.docId === select.value);
function describe(file, index) {
  const step = file.steps[index];
  if (!step) return '';
  const when = new Date(step.ts).toLocaleString();
  const who = step.userId === null ? 'Starting point' : (colors.get(step.userId)?.name ?? 'Someone');
  return (index + 1) + ' of ' + file.steps.length + ' · ' + who + ' · ' + when;
}
function request() {
  const file = currentFile();
  if (!file) return;
  byId('when').textContent = describe(file, Number(slider.value));
  vscode.postMessage({ type: 'frame', docId: file.docId, step: Number(slider.value) });
}
function chooseFile() {
  const file = currentFile();
  if (!file) return;
  slider.max = String(Math.max(0, file.steps.length - 1));
  slider.value = slider.max;
  request();
}
select.addEventListener('change', chooseFile);
slider.addEventListener('input', request);
window.addEventListener('message', (event) => {
  const message = event.data;
  if (message.type !== 'frame' || message.docId !== select.value || message.step !== Number(slider.value)) return;
  const text = byId('text');
  text.replaceChildren();
  for (const run of message.runs) {
    const span = document.createElement('span');
    span.textContent = run.text;
    const person = run.userId === null ? undefined : colors.get(run.userId);
    if (person) {
      span.style.borderBottomColor = person.color;
      span.title = person.name;
    }
    text.append(span);
  }
});
const table = byId('contributions');
if (view.contributions.length === 0) {
  table.outerHTML = '<p class="empty">No one has changed anything yet.</p>';
} else {
  const head = table.createTHead().insertRow();
  for (const [label, numeric] of [['Person', false], ['Characters added', true], ['Characters removed', true], ['Lines added', true], ['Lines removed', true], ['Files', true], ['Active minutes', true]]) {
    const cell = document.createElement('th');
    cell.textContent = label;
    if (numeric) cell.className = 'num';
    head.append(cell);
  }
  const body = table.createTBody();
  for (const person of view.contributions) {
    const row = body.insertRow();
    const values = [person.name, person.charactersAdded, person.charactersRemoved, person.linesAdded, person.linesRemoved, person.files.length, person.activeMinutes];
    values.forEach((value, index) => {
      const cell = row.insertCell();
      cell.textContent = String(value);
      if (index > 0) cell.className = 'num';
      if (index === 5) cell.title = person.files.join('\\n');
    });
  }
}
chooseFile();
</script>
</body>
</html>`;
}
