/**
 * Free-text memory search: which words of a question it looks for, and from how
 * many matching rows of a layer it chooses. The Hermes plugin has the same rule
 * in `hermes-plugin/memory_words.py`; the tests of both read one table of
 * examples, `test/fixtures/memory-search-words.json`.
 */

/**
 * How many matching rows each layer hands over before they are ranked and cut to
 * what was asked for. The store returns them in no particular order.
 */
export const MEMORY_SEARCH_CANDIDATES = 200;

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
