import { coeditApi, recentLogLines } from './support.js';

const ANNOTATION_LIMIT = 3_800;

function escapeAnnotation(text: string): string {
  return text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

before(async () => {
  await coeditApi();
});

afterEach(function reportFailureToCi() {
  const test = this.currentTest;
  if (process.env['GITHUB_ACTIONS'] !== 'true' || test?.state !== 'failed') {
    return;
  }
  const error = (test as { err?: Error }).err;
  const failure = error === undefined ? 'failed' : `${error.message}\n${error.stack ?? ''}`;
  const head = `${failure.slice(0, 900)}\n--- recent log ---\n`;
  const log = recentLogLines()
    .filter((line) => !line.startsWith('debug:'))
    .join('\n')
    .slice(-(ANNOTATION_LIMIT - head.length));
  globalThis.console.log(
    `::error title=${escapeAnnotation(test.fullTitle())}::${escapeAnnotation(head + log)}`,
  );
});
