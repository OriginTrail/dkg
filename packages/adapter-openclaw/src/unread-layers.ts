import { DAEMON_READ_AUTHORITY_UNAVAILABLE_CODE } from '@origintrail-official/dkg-core/daemon-request-deadlines';
import { DkgDaemonHttpError } from './daemon-http-error.js';
import type { MemoryLayer, MemorySearchResult } from './types.js';

/** What the `memory_search` tool answers with: the hits, and the layers that could not be read, if any. */
export interface MemorySearchOutcome {
  hits: MemorySearchResult[];
  not_searched?: MemoryLayer[];
  note?: string;
}

/** The answer for shared memory that a node is still loading, shortly after a start. */
const isNotReady = (error: unknown): boolean => error instanceof DkgDaemonHttpError && error.status === 503
  && (error.body as { code?: unknown } | null | undefined)?.code === DAEMON_READ_AUTHORITY_UNAVAILABLE_CODE;

export function unreadLayers(unread: Array<{ layer: MemoryLayer; error: unknown }>): Omit<MemorySearchOutcome, 'hits'> {
  if (unread.length === 0) return {};
  return {
    not_searched: unread.map(({ layer }) => layer),
    note: 'The layers in not_searched could not be read, so hits may be missing.'
      + (unread.every(({ error }) => isNotReady(error)) ? ' They are not ready yet: ask again in a moment.' : ''),
  };
}
