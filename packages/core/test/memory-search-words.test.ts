import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MEMORY_SEARCH_CANDIDATES, memorySearchWords } from '../src/index.js';

// The Hermes plugin, the MCP tool and the OpenClaw adapter read the same table.
const examples: Array<[string, string[]]> = JSON.parse(
  readFileSync(new URL('./fixtures/memory-search-words.json', import.meta.url), 'utf8'),
);

describe('memorySearchWords', () => {
  it.each(examples)('takes the words of %j', (question, words) => {
    expect(memorySearchWords(question)).toEqual(words);
  });

  it('stays quick on a long run of punctuation', () => {
    const run = '!'.repeat(200_000);
    const startedAt = performance.now();
    expect(memorySearchWords(`${run}lantern${run} ${run}`)).toEqual(['lantern']);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it('asks every layer for more rows than a search can be asked to return', () => {
    expect(MEMORY_SEARCH_CANDIDATES).toBeGreaterThan(100);
  });
});
