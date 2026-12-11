import {
  fromBase64,
  isTextMime,
  NO_OUTPUTS,
  toBase64,
  type CellData,
  type CellMetadata,
  type CellOutputs,
  type OutputItem,
} from '@coedit/core';
import * as vscode from 'vscode';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function cellDataOf(cell: vscode.NotebookCell): CellData {
  return {
    kind: cell.kind === vscode.NotebookCellKind.Markup ? 'markup' : 'code',
    language: cell.document.languageId,
    source: cell.document.getText(),
    metadata: { ...cell.metadata },
  };
}

export function sameMetadata(left: CellMetadata, right: CellMetadata): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function itemOf(item: vscode.NotebookCellOutputItem): OutputItem {
  return isTextMime(item.mime)
    ? { mime: item.mime, text: decoder.decode(item.data) }
    : { mime: item.mime, data: toBase64(item.data) };
}

export function outputsOf(cell: vscode.NotebookCell, mask: (text: string) => string): CellOutputs {
  if (cell.kind === vscode.NotebookCellKind.Markup) {
    return NO_OUTPUTS;
  }
  return {
    outputs: cell.outputs.map((output) => ({
      items: output.items.map((item) => {
        const converted = itemOf(item);
        return converted.text === undefined
          ? converted
          : { ...converted, text: mask(converted.text) };
      }),
      ...(output.metadata === undefined ? {} : { metadata: { ...output.metadata } }),
    })),
    executionOrder: cell.executionSummary?.executionOrder ?? null,
    success: cell.executionSummary?.success ?? null,
  };
}

export function toVscodeOutputs(outputs: CellOutputs): vscode.NotebookCellOutput[] {
  return outputs.outputs.map(
    (output) =>
      new vscode.NotebookCellOutput(
        output.items.map(
          (item) =>
            new vscode.NotebookCellOutputItem(
              item.data === undefined ? encoder.encode(item.text ?? '') : fromBase64(item.data),
              item.mime,
            ),
        ),
        output.metadata,
      ),
  );
}

export function toCellData(cell: CellData, outputs: CellOutputs): vscode.NotebookCellData {
  const data = new vscode.NotebookCellData(
    cell.kind === 'markup' ? vscode.NotebookCellKind.Markup : vscode.NotebookCellKind.Code,
    cell.source,
    cell.language,
  );
  data.metadata = cell.metadata;
  if (cell.kind === 'code') {
    data.outputs = toVscodeOutputs(outputs);
    if (outputs.executionOrder !== null || outputs.success !== null) {
      data.executionSummary = {
        ...(outputs.executionOrder === null ? {} : { executionOrder: outputs.executionOrder }),
        ...(outputs.success === null ? {} : { success: outputs.success }),
      };
    }
  }
  return data;
}

export function kindOf(cell: vscode.NotebookCell): CellData['kind'] {
  return cell.kind === vscode.NotebookCellKind.Markup ? 'markup' : 'code';
}
