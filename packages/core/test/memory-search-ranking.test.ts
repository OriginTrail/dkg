import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { addUnseenMemoryRows, compareMemoryRanks, memoryRowRanker, unseenMemoryWords } from '../src/index.js';

// The Hermes plugin reads the same table.
const table: {
  order: Array<{ name: string; words: string[]; rows: Array<[string, number, number?]>; order: string[] }>;
  unseen: Array<{ name: string; words: string[]; layers: Array<Array<[string, number]>>; ask: string[] }>;
} = JSON.parse(readFileSync(new URL('./fixtures/memory-search-ranking.json', import.meta.url), 'utf8'));

describe('memoryRowRanker', () => {
  it.each(table.order)('$name', ({ words, rows, order }) => {
    const all = rows.flatMap(([text, trust, copies = 1]) => Array.from({ length: copies }, () => ({ text, trust })));
    const rank = memoryRowRanker(words, all.map((row) => row.text));
    const sorted = all.map((row) => ({ text: row.text, at: rank(row.text, row.trust) }))
      .sort((a, b) => compareMemoryRanks(a.at, b.at));
    expect([...new Set(sorted.map((row) => row.text))]).toEqual(order);
  });
});

describe('unseenMemoryWords', () => {
  it.each(table.unseen)('$name', ({ words, layers, ask }) => {
    const rows = layers.map((layer) => layer.flatMap(([text, copies]) => Array<string>(copies).fill(text)));
    expect(unseenMemoryWords(words, rows)).toEqual(ask);
  });
});

describe('addUnseenMemoryRows', () => {
  const layers = () => [{ bindings: Array<string>(200).fill('a row') }, { bindings: ['a short layer'] }];
  const text = (row: string) => row;

  it('asks the full layers only and adds what they answer', async () => {
    const read = layers();
    const ask = vi.fn(async () => ['the lantern']);
    await addUnseenMemoryRows(['lantern'], read, text, ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(read[0], ['lantern']);
    expect(read[0].bindings).toHaveLength(201);
    expect(read[1].bindings).toHaveLength(1);
  });

  it('keeps the first rows when the question fails', async () => {
    const read = layers();
    await addUnseenMemoryRows(['lantern'], read, text, async () => { throw new Error('no answer'); });
    expect(read[0].bindings).toHaveLength(200);
  });

  it('stops waiting, and ignores what comes later', async () => {
    const read = layers();
    let answer!: (rows: string[]) => void;
    await addUnseenMemoryRows(['lantern'], read, text, () => new Promise<string[]>((resolve) => { answer = resolve; }), 20);
    answer(['the lantern']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(read[0].bindings).toHaveLength(200);
  });

  it('asks nothing when there is no time left', async () => {
    const ask = vi.fn(async () => []);
    await addUnseenMemoryRows(['lantern'], layers(), text, ask, 0);
    expect(ask).not.toHaveBeenCalled();
  });
});
