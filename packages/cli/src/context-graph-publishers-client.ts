// SPDX-License-Identifier: Apache-2.0

/** A curated context graph's publisher list (OT-RFC-76): who may author Knowledge Assets in it. */
export interface ContextGraphPublishersResponse {
  contextGraphId: string;
  onChainId: string;
  publishers: string[];
}

/** The receipt's changes and the list at the end of its block, if the RPC can serve it. */
export interface ContextGraphPublishersChangeResponse extends Omit<ContextGraphPublishersResponse, 'publishers'> {
  publishers: string[] | null;
  changed: string[];
  txHash?: string;
}

/** The daemon's publisher-list endpoints, for `ApiClient.publishers`. */
export function createContextGraphPublishersClient(
  get: <T>(path: string) => Promise<T>,
  post: <T>(path: string, body: unknown) => Promise<T>,
) {
  const at = (contextGraphId: string, route: string) => `/api/context-graph/${encodeURIComponent(contextGraphId)}/${route}`;
  return {
    /** The graph's publisher list; whoever may read the graph may read it. */
    list(contextGraphId: string): Promise<ContextGraphPublishersResponse> {
      return get<ContextGraphPublishersResponse>(at(contextGraphId, 'publishers'));
    },
    /** Add keys to the list, in one transaction from the node wallet that owns the graph; the graph's curator only. */
    add(contextGraphId: string, publishers: string[]): Promise<ContextGraphPublishersChangeResponse> {
      return post<ContextGraphPublishersChangeResponse>(at(contextGraphId, 'add-publishers'), { publishers });
    },
    /** Remove keys from the list; the graph's curator only. An empty list stops all publishing into a curated graph. */
    remove(contextGraphId: string, publishers: string[]): Promise<ContextGraphPublishersChangeResponse> {
      return post<ContextGraphPublishersChangeResponse>(at(contextGraphId, 'remove-publishers'), { publishers });
    },
  };
}
