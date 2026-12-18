// SPDX-License-Identifier: Apache-2.0
import { stripQuotes } from './cli-helpers.js';
import type { BindingRow } from './query-bindings.js';

export function* formatBindings(rows: readonly BindingRow[]): Generator<string> {
  if (!rows.length) {
    yield 'No results.';
    return;
  }
  const widths = new Map<string, number>();
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      widths.set(key, Math.max(widths.get(key) ?? key.length, stripQuotes(value).length));
    }
  }
  const columns = Array.from(widths, ([key, width]) => ({ key, width }));
  // Never wrap a term. The last cell needs no padding, even for a long literal.
  const last = columns.length - 1;
  if (last >= 0) columns[last].width = columns[last].key.length;
  if (columns.reduce((n, col) => n + col.width + 2, 0) > 240) {
    // Avoid unbounded padding for wide or sparse rows.
    for (const row of rows) yield JSON.stringify(row);
  } else {
    yield columns.map(({ key, width }) => key.padEnd(width)).join('  ');
    yield columns.map(({ width }) => '─'.repeat(width)).join('  ');
    for (const row of rows) {
      yield columns.map(({ key, width }) =>
        (Object.hasOwn(row, key) ? stripQuotes(row[key]) : '').padEnd(width)).join('  ');
    }
  }
  yield `\n${rows.length} row(s)`;
}
