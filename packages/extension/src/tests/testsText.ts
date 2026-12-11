import { resultsText, type TestFailure, type TestResults } from '@coedit/core';

export function failureTitle(failure: TestFailure): string {
  const firstLine = failure.message.split('\n').find((line) => line.trim().length > 0) ?? '';
  const name = failure.suite.length > 0 ? `${failure.suite} › ${failure.name}` : failure.name;
  return firstLine.length > 0 ? `${name}: ${firstLine.trim()}` : name;
}

export function statusText(results: TestResults): string {
  return `$(${results.failed > 0 ? 'error' : 'pass'}) ${resultsText(results)}`;
}
