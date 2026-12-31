// SPDX-License-Identifier: Apache-2.0

/** The stores that keep all data in the node's memory and save it as one file. */
const SAVED_AS_ONE_FILE: ReadonlySet<string> = new Set(['oxigraph-worker', 'oxigraph-persistent']);

const GUIDE = 'https://github.com/OriginTrail/dkg/blob/main/docs/use-dkg/storage-sparql-http.md';

/** What the operator of such a node should know, in one line; undefined for every other store. */
export function embeddedStoreNote(backend: string | undefined): string | undefined {
  if (!SAVED_AS_ONE_FILE.has(backend ?? 'oxigraph-worker')) return undefined;
  return 'Embedded store: all data is kept in memory and every save writes all of it again, which gets slow from about a million rows on. '
    + 'Read the guide before you change store.backend: the node then starts with an empty store, your data is not moved, '
    + `and older published assets are not fetched again by themselves: ${GUIDE}`;
}
