/**
 * Free-text memory search: the words of a question it looks for, how many rows a
 * layer hands over, what is asked a second time, and in which order rows come.
 * The Hermes plugin has the same rules in `hermes-plugin/memory_words.py`; the
 * tests of both read the tables in `test/fixtures/memory-search-*.json`.
 */

/**
 * How many matching rows each layer hands over before they are ranked and cut to
 * what was asked for. The store returns them in no particular order.
 */
export const MEMORY_SEARCH_CANDIDATES = 200;

/** How many rows a full layer hands over when it is asked for words no row had. */
export const MEMORY_SEARCH_SECOND_ROWS = 50;

// Punctuation and symbols before the word, the word, and a `+` or `#` written
// straight after it: `C++` and `C#` are names.
const WORD = /^[\p{P}\p{S}]*((?:.*[^\p{P}\p{S}])?)([+#]*)/su;

/**
 * The words of `query`, without punctuation and symbols at their edges; what is
 * inside a word stays. Words shorter than two characters are left out. When that
 * leaves nothing, the words are taken as they are written.
 */
export function memorySearchWords(query: string): string[] {
  const written = query.toLowerCase().split(/\s+/);
  const bare = written.map((word) => {
    const [, core, suffix] = WORD.exec(word)!;
    return core ? core + suffix : '';
  });
  const usable = (words: string[]) => [...new Set(words.filter((word) => word.length >= 2))];
  const words = usable(bare);
  return words.length > 0 ? words : usable(written);
}

/** Where a row stands among the rows of one search. */
export interface MemoryRowRank {
  rank: number;
  matched: number;
}

/** Sort order: the higher rank first, then the row with more of the words. */
export const compareMemoryRanks = (a: MemoryRowRank, b: MemoryRowRank): number =>
  b.rank - a.rank || b.matched - a.matched;

/**
 * Ranks a row by the words it contains. A word counts for more the fewer of all
 * the rows that were handed over (`texts`) contain it. Its weight is squared, so
 * that several words which half of the rows have don't outweigh a rare one.
 */
export function memoryRowRanker(words: string[], texts: string[]): (text: string, trustWeight: number) => MemoryRowRank {
  const all = texts.map((text) => text.toLowerCase());
  const weights = words.map((word) => {
    const rows = all.filter((text) => text.includes(word)).length;
    const weight = Math.max(1e-6, Math.log((all.length + 1) / (rows + 0.5)));
    return weight * weight;
  });
  return (text, trustWeight) => {
    const lower = text.toLowerCase();
    let rank = 0;
    let matched = 0;
    words.forEach((word, index) => {
      if (!lower.includes(word)) return;
      rank += weights[index];
      matched += 1;
    });
    return { rank: rank * trustWeight, matched };
  };
}

/**
 * The words to ask for once more: those that no row contains, at most the three
 * longest. None when no layer was full, because every match is there already.
 */
export function unseenMemoryWords(words: string[], layers: string[][]): string[] {
  if (!layers.some((texts) => texts.length >= MEMORY_SEARCH_CANDIDATES)) return [];
  const all = layers.flat().map((text) => text.toLowerCase());
  return words
    .filter((word) => !all.some((text) => text.includes(word)))
    .sort((a, b) => [...b].length - [...a].length)
    .slice(0, 3);
}

/**
 * The second round: asks each full layer for the unseen words and adds what it
 * answers to its rows. A question that fails adds nothing. Each one goes over a
 * whole layer, so it is for a search somebody asked for, not for one before
 * every message.
 */
export async function addUnseenMemoryRows<Row, Layer extends { bindings: Row[] }>(
  words: string[],
  layers: Layer[],
  textOf: (row: Row) => string,
  ask: (layer: Layer, unseen: string[]) => Promise<Row[]>,
): Promise<void> {
  const unseen = unseenMemoryWords(words, layers.map((layer) => layer.bindings.map(textOf)));
  if (unseen.length === 0) return;
  const full = layers.filter((layer) => layer.bindings.length >= MEMORY_SEARCH_CANDIDATES);
  await Promise.all(full.map(async (layer) => {
    try {
      layer.bindings = layer.bindings.concat(await ask(layer, unseen));
    } catch {
      // What the first round brought stands.
    }
  }));
}
