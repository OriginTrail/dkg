// SPDX-License-Identifier: Apache-2.0
/** A replacement of one source span. */
export interface SourceEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** The text with these edits, given in any order. */
export function applySourceEdits(text: string, edits: readonly SourceEdit[]): string {
  let source = text;
  // From the end; at one offset, a replacement before an insertion, so the insertion stays in front of it.
  for (const edit of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    source = `${source.slice(0, edit.start)}${edit.text}${source.slice(edit.end)}`;
  }
  return source;
}
