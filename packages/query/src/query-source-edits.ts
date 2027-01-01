// SPDX-License-Identifier: Apache-2.0
/** A replacement of one source span. */
export interface SourceEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export function applyEdits(text: string, edits: SourceEdit[]): string {
  let source = text;
  // From the end; at one offset, a replacement before an insertion, so the insertion stays in front of it.
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    source = `${source.slice(0, edit.start)}${edit.text}${source.slice(edit.end)}`;
  }
  return source;
}
