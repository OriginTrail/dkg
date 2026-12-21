// SPDX-License-Identifier: Apache-2.0
export type BindingRow = Record<string, string>;

export function isBindingTable(rows: unknown): rows is BindingRow[] {
  return Array.isArray(rows) && rows.every(row => row !== null && typeof row === 'object'
    && !Array.isArray(row) && Object.values(row).every(value => typeof value === 'string'));
}

export function remoteBindings(raw: string): BindingRow[] | undefined {
  try {
    const rows: unknown = JSON.parse(raw);
    if (isBindingTable(rows)) return rows;
  } catch { /* Keep unknown response formats visible to the caller. */ }
  return undefined;
}
