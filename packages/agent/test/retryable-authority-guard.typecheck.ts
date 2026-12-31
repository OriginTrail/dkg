import { isRetryableContextGraphAuthorityUnavailableError } from '../src/index.js';
import type { ContextGraphAuthorityUnavailableMarker } from '../src/internal/context-graph-authority/context-graph-authority.js';

export function narrowRetryableAuthority(value: unknown): ContextGraphAuthorityUnavailableMarker | undefined {
  if (isRetryableContextGraphAuthorityUnavailableError(value)) {
    const code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' = value.code;
    const marker: ContextGraphAuthorityUnavailableMarker = value;
    void code;
    return marker;
  }
  return undefined;
}
