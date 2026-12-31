// SPDX-License-Identifier: Apache-2.0
/** A replacement of one source span. */
export interface SourceEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** The text with these edits, given in any order. */
export function applySourceEdits(text: string, edits: readonly SourceEdit[]): string {
  const parts: string[] = [];
  let from = 0;
  // At one offset an insertion stands in front of a replacement, and of two insertions the later one comes first.
  for (const edit of [...edits].reverse().sort((a, b) => a.start - b.start || a.end - b.end)) {
    parts.push(text.slice(from, edit.start), edit.text);
    from = edit.end;
  }
  return `${parts.join('')}${text.slice(from)}`;
}
