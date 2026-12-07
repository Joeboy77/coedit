import * as vscode from 'vscode';
import type { MergedFile } from '../host/returnMerge.js';
import type { ReturnReview } from '../session/session.js';
import { REVIEW_CHOICES, reviewDetail, reviewHeadline } from './returnReviewText.js';

export const MERGE_PREVIEW_SCHEME = 'coedit-merge';

export class MergePreviews implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly contents = new Map<string, string>();
  private readonly registration: vscode.Disposable;
  private generation = 0;

  constructor() {
    this.registration = vscode.workspace.registerTextDocumentContentProvider(
      MERGE_PREVIEW_SCHEME,
      this,
    );
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  show(files: readonly MergedFile[]): vscode.Uri[] {
    this.generation += 1;
    this.contents.clear();
    return files.map((file) => {
      const preview = vscode.Uri.from({
        scheme: MERGE_PREVIEW_SCHEME,
        path: `/${file.path}`,
        query: `v=${String(this.generation)}`,
      });
      this.contents.set(preview.toString(), file.merged);
      return preview;
    });
  }

  clear(): void {
    this.contents.clear();
  }

  dispose(): void {
    this.contents.clear();
    this.registration.dispose();
  }
}

export async function reviewReturn(
  previews: MergePreviews,
  review: ReturnReview,
): Promise<boolean> {
  const headline = reviewHeadline(review.summary, review.people);
  const first = await vscode.window.showInformationMessage(
    headline,
    { modal: true, detail: reviewDetail(review.summary, review.files) },
    REVIEW_CHOICES.apply,
    REVIEW_CHOICES.review,
  );
  if (first !== REVIEW_CHOICES.review) {
    return first === REVIEW_CHOICES.apply;
  }
  try {
    const previewUris = previews.show(review.files);
    const resources = review.files.map((file, index): [vscode.Uri, vscode.Uri, vscode.Uri] => {
      const disk = vscode.Uri.joinPath(review.root, ...file.path.split('/'));
      return [disk, disk, previewUris[index] ?? disk];
    });
    await vscode.commands.executeCommand(
      'vscode.changes',
      'CoEdit: changes made while you were away',
      resources,
    );
    const second = await vscode.window.showInformationMessage(
      headline,
      REVIEW_CHOICES.apply,
      REVIEW_CHOICES.later,
    );
    return second === REVIEW_CHOICES.apply;
  } finally {
    previews.clear();
  }
}
