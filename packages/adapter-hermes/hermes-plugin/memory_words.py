"""Free-text memory search: words, candidate rows, the second round and the order.

The same rules as ``packages/core/src/memory-search-words.ts``. The tests of both
read the tables in ``packages/core/test/fixtures/memory-search-*.json``.
"""

from __future__ import annotations

import math
import unicodedata
from typing import Any, Callable, Dict, List, Tuple

# How many matching rows each layer hands over before they are ranked and cut to
# what was asked for. The store returns them in no particular order.
MEMORY_SEARCH_CANDIDATES = 200
# How many rows a full layer hands over when it is asked for words no row had.
MEMORY_SEARCH_SECOND_ROWS = 50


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


def memory_row_ranker(words: List[str], texts: List[str]) -> Callable[[str, float], Tuple[float, int]]:
    """Ranks a row by the words it contains, as ``(rank, matched words)``.

    A word counts for more the fewer of all the rows handed over (``texts``)
    contain it. Its weight is squared, so that several words which half of the
    rows have don't outweigh a rare one.
    """
    every = [text.lower() for text in texts]
    plain = [
        max(1e-6, math.log((len(every) + 1) / (sum(word in text for text in every) + 0.5)))
        for word in words
    ]
    weights = [weight * weight for weight in plain]

    def rank(text: str, trust_weight: float) -> Tuple[float, int]:
        lower = text.lower()
        found = [weight for word, weight in zip(words, weights) if word in lower]
        total = 0.0
        for weight in found:
            total += weight
        return total * trust_weight, len(found)

    return rank


def unseen_memory_words(words: List[str], layers: List[List[str]]) -> List[str]:
    """The words to ask for once more: in no row, at most the three longest.

    None when no layer was full, because every match is there already.
    """
    if not any(len(texts) >= MEMORY_SEARCH_CANDIDATES for texts in layers):
        return []
    every = [text.lower() for texts in layers for text in texts]
    unseen = [word for word in words if not any(word in text for text in every)]
    return sorted(unseen, key=len, reverse=True)[:3]


def add_unseen_memory_rows(
    words: List[str],
    layers: List[List[Any]],
    text_of: Callable[[Any], str],
    ask: Callable[[int, List[str]], List[Any]],
) -> List[List[Any]]:
    """The second round: each full layer's rows, plus what it has for the unseen words.

    ``ask(index, unseen)`` asks the layer at ``index``; it answers with no rows
    when it fails.
    """
    unseen = unseen_memory_words(words, [[text_of(row) for row in rows] for rows in layers])
    return [
        rows + ask(index, unseen) if unseen and len(rows) >= MEMORY_SEARCH_CANDIDATES else rows
        for index, rows in enumerate(layers)
    ]


_TRUST_ORDER = {
    "agent-context-vm": 3,
    "project-vm": 3,
    "agent-context-swm": 2,
    "project-swm": 2,
    "agent-context-wm": 1,
    "project-wm": 1,
}


def ranked_memory_hits(hits: List[Dict[str, Any]], limit: int) -> List[Dict[str, Any]]:
    """One hit for each source and path (highest trust, then highest rank), best first."""
    best: Dict[str, Dict[str, Any]] = {}
    for hit in hits:
        key = f"{hit.get('source')}::{hit.get('path')}"
        existing = best.get(key)
        place = (_TRUST_ORDER.get(str(hit.get("layer")), 1), hit["_rank"])
        if not existing or place > (_TRUST_ORDER.get(str(existing.get("layer")), 1), existing["_rank"]):
            best[key] = hit
    # "_rank" is (rank, matched words); rows that stand level stay as they came.
    ranked = sorted(best.values(), key=lambda hit: hit["_rank"], reverse=True)[:limit]
    return [{key: value for key, value in hit.items() if key != "_rank"} for hit in ranked]
