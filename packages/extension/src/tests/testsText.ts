import { resultsText, type TestResults } from '@coedit/core';

export { failureTitle } from '@coedit/core';

export function statusText(results: TestResults): string {
  return `$(${results.failed > 0 ? 'error' : 'pass'}) ${resultsText(results)}`;
}
