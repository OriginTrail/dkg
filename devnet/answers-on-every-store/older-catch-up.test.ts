// SPDX-License-Identifier: Apache-2.0
/**
 * "The older catch-up brought nothing" is read from lines that are not in a
 * log. A run can't tell a silent catch-up from one that words its lines
 * differently by now, so the words are held against the product's source here.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { olderCatchUpLines } from './older-catch-up.js';

const SOURCE = resolve(import.meta.dirname, '../../packages/agent/src/sync/requester/shared-memory-sync.ts');
/** How the source writes a line that says what a pass stored, up to the end of its first piece. */
const STORED = [
  ['a share was copied', /logInfo\(ctx, `([^`]*materialized snapshot [^`]*)`/g],
  ['the copied shares of a pass', /logInfo\(ctx, `([^`]*materialized \$\{\w+\} graph-scoped [^`]*)`/g],
  ['the other rows of a pass, at its end', /logInfo\(ctx, `([^`]* data \+ [^`]* meta triples)`/g],
] as const;

describe('the lines of the older catch-up', () => {
  it.each(STORED)('are found as the product writes them: %s', (_what, pattern) => {
    const written = [...readFileSync(SOURCE, 'utf8').matchAll(pattern)].map((match) => match[1]!);
    expect(written.length, `lines like ${pattern} in shared-memory-sync.ts`).toBeGreaterThan(0);
    for (const template of written) {
      const line = `2026-01-01 00:00:00 sync [Agent] ${template.replace('${pid}', 'graph-1')}`;
      expect(olderCatchUpLines(`before\n${line}\nafter`, 'graph-1'), template).toEqual([line]);
      expect(olderCatchUpLines(line, 'graph-2'), 'of another graph').toEqual([]);
    }
  });
});
