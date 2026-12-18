// SPDX-License-Identifier: Apache-2.0
export type BindingRow = Record<string, string>;

export function isBindingTable(rows: unknown): rows is BindingRow[] {
  return Array.isArray(rows) && rows.every(row => row !== null && typeof row === 'object'
    && !Array.isArray(row) && Object.values(row).every(value => typeof value === 'string'));
}
