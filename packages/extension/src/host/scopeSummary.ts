import type { ManifestEntry } from '@coedit/core';

export const PREVIEW_WITHHELD_LIMIT = 8;

export interface ScopeSummary {
  readonly files: number;
  readonly folders: number;
  readonly readOnlyFiles: number;
  readonly withheld: readonly string[];
  readonly truncated: boolean;
}

export interface SummaryText {
  readonly message: string;
  readonly detail: string;
}

export function summariseScope(
  entries: ReadonlyMap<string, ManifestEntry>,
  withheld: readonly string[],
  truncated: boolean,
): ScopeSummary {
  let files = 0;
  let folders = 0;
  let readOnlyFiles = 0;
  for (const entry of entries.values()) {
    if (entry.protected) {
      continue;
    }
    if (entry.kind === 'dir') {
      folders += 1;
    } else {
      files += 1;
      if (entry.readOnly) {
        readOnlyFiles += 1;
      }
    }
  }
  return { files, folders, readOnlyFiles, withheld: [...withheld].sort(), truncated };
}

function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

export function describeScope(
  label: string,
  summary: ScopeSummary,
  hidesGitignored: boolean,
): SummaryText {
  const lines = [
    `${plural(summary.files, 'file', 'files')} in ${plural(summary.folders, 'folder', 'folders')} will be shared.`,
  ];
  if (summary.readOnlyFiles > 0) {
    lines.push(
      `${plural(summary.readOnlyFiles, 'binary or large file is', 'binary or large files are')} read-only for guests.`,
    );
  }
  if (summary.withheld.length === 0) {
    lines.push('No files match your protection rules.');
  } else {
    const shown = summary.withheld.slice(0, PREVIEW_WITHHELD_LIMIT);
    const more = summary.withheld.length - shown.length;
    lines.push(
      `${plural(summary.withheld.length, 'protected path stays', 'protected paths stay')} on this computer. Guests see only the name:`,
      ...shown.map((path) => `  • ${path}`),
      ...(more > 0 ? [`  • and ${String(more)} more`] : []),
    );
  }
  if (hidesGitignored) {
    lines.push('Files ignored by .gitignore are hidden from guests.');
  }
  if (summary.truncated) {
    lines.push('This folder is very large, so only part of it will be shared.');
  }
  return { message: `Share ${label} with CoEdit?`, detail: lines.join('\n') };
}
