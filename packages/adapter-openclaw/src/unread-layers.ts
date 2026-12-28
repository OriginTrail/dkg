import { DkgDaemonHttpError, isNotReadyAnswer } from './daemon-http-error.js';
import type { MemoryLayer, MemorySearchResult } from './types.js';

/** What the `memory_search` tool answers with: the hits, and the layers that could not be read, if any. */
export interface MemorySearchOutcome {
  hits: MemorySearchResult[];
  not_searched?: MemoryLayer[];
  note?: string;
}

const isNotReady = (error: unknown): boolean =>
  error instanceof DkgDaemonHttpError && isNotReadyAnswer(error.status, error.body);

export function unreadLayers(unread: Array<{ layer: MemoryLayer; error: unknown }>): Omit<MemorySearchOutcome, 'hits'> {
  if (unread.length === 0) return {};
  return {
    not_searched: unread.map(({ layer }) => layer),
    note: 'The layers in not_searched could not be read, so hits may be missing.'
      + (unread.every(({ error }) => isNotReady(error)) ? ' They are not ready yet: ask again in a moment.' : ''),
  };
}
