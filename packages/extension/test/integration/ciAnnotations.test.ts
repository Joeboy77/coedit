import { coeditApi, recentLogLines } from './support.js';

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
  const detail = `${failure.slice(0, 1500)}\n--- recent log ---\n${recentLogLines().join('\n')}`;
  globalThis.console.log(
    `::error title=${escapeAnnotation(test.fullTitle())}::${escapeAnnotation(detail.slice(-6000))}`,
  );
});
