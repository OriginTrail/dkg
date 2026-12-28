"""Free-text memory search: the words of a question, and how many rows to choose from.

The same rule as ``packages/core/src/memory-search-words.ts``. The tests of both
read one table of examples, ``packages/core/test/fixtures/memory-search-words.json``.
"""

from __future__ import annotations

import unicodedata
from typing import List

# How many matching rows each layer hands over before they are ranked and cut to
# what was asked for. The store returns them in no particular order.
MEMORY_SEARCH_CANDIDATES = 200


def _is_edge(char: str) -> bool:
    """Punctuation or a symbol."""
    return unicodedata.category(char)[0] in "PS"


def _bare_word(word: str) -> str:
    start, end = 0, len(word)
    while start < end and _is_edge(word[start]):
        start += 1
    while end > start and _is_edge(word[end - 1]):
        end -= 1
    if start == end:
        return ""
    # A "+" or "#" written straight after the word stays: C++ and C# are names.
    while end < len(word) and word[end] in "+#":
        end += 1
    return word[start:end]


def memory_search_words(query: str) -> List[str]:
    """The words of ``query``, without punctuation and symbols at their edges.

    What is inside a word stays. Words shorter than two characters are left out.
    When that leaves nothing, the words are taken as they are written.
    """
    written = query.lower().split()

    def usable(words: List[str]) -> List[str]:
        return list(dict.fromkeys(word for word in words if len(word) >= 2))

    return usable([_bare_word(word) for word in written]) or usable(written)


def keyword_overlap(text: str, keywords: List[str]) -> float:
    lower = text.lower()
    if not keywords:
        return 0.0
    return len([keyword for keyword in keywords if keyword in lower]) / len(keywords)
