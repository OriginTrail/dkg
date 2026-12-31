// SPDX-License-Identifier: Apache-2.0

/**
 * Shares that a publish still needs. The clean-up of shared memory leaves an
 * expired share in place while this node publishes the asset, while a queued
 * publish of the share is unfinished, and while a transaction of the asset can
 * still become something. One that is over and only waits to be forgotten holds
 * nothing back. Its content is what the node records as published in the end.
 *
 * A round reads the open publishes once, before it lists any share. Nearly
 * always there are none. Otherwise it asks, in each graph that has expired
 * shares, which of them an open publish needs, and leaves these out.
 * What came later is seen under the lock of the asset (see swm-expiry.ts).
 */

import { isSafeIri, sparqlIri, sparqlString } from '@origintrail-official/dkg-core';
import { readUnfinishedPublishShares } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { stripLiteral } from './dkg-agent-utils.js';
import { UNCONFIRMED_PUBLISHES_GRAPH, UNCONFIRMED_PUBLISH_UAL } from './late-publish-store.js';

const DKG = 'http://dkg.io/ontology/';
/** Share operation ids, or assets, named in one request. */
const NAMES_PER_REQUEST = 200;

export interface OpenPublishes {
  /** The share operation ids of the queued publishes that are not finished. */
  readonly shareOperationIds: readonly string[];
  /** The assets that have a transaction which is not over. */
  readonly assets: readonly string[];
}

/**
 * All of this node, without the assets of which `hasOnlyEndedPublishes` tells that their transactions are over. When it
 * cannot tell, that asset keeps its shares, and `warn` gets one line for all of them. Rejects when one of the two lists cannot be read.
 */
export async function readOpenPublishes(
  store: TripleStore, hasOnlyEndedPublishes: (kaUal: string) => Promise<boolean>, warn: (message: string) => void,
): Promise<OpenPublishes> {
  const shareOperationIds = await readUnfinishedPublishShares(store);
  const unsettled = await store.query(
    `SELECT DISTINCT ?ual WHERE { GRAPH <${UNCONFIRMED_PUBLISHES_GRAPH}> { ?tx <${UNCONFIRMED_PUBLISH_UAL}> ?ual } }`,
    { source: 'agent.openPublishes.transactions' },
  );
  if (unsettled.type !== 'bindings') throw new Error('The transactions that are not settled cannot be read');
  const assets: string[] = [];
  const failed: string[] = [];
  for (const row of unsettled.bindings) {
    const kaUal = stripLiteral(row['ual']!);
    const isEnded = await hasOnlyEndedPublishes(kaUal).catch((error: unknown) => {
      failed.push(`${kaUal}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    });
    if (!isEnded) assets.push(kaUal);
  }
  if (failed.length > 0) {
    warn(`SWM cleanup keeps the expired shares of ${failed.length} asset(s) whose publish transactions cannot be read, first of ${failed[0]}`);
  }
  return { shareOperationIds, assets };
}

/**
 * The operations of `metaGraph` from before `cutoff` that `open` needs. The time
 * is compared outside the `GRAPH` block: inside, Oxigraph goes through all
 * operations for each name.
 */
export async function expiredOperationsInUse(
  store: TripleStore, metaGraph: string, cutoff: string, open: OpenPublishes,
): Promise<string[]> {
  const found = new Set<string>();
  const ask = async (predicate: string, names: readonly string[]) => {
    for (let at = 0; at < names.length; at += NAMES_PER_REQUEST) {
      const result = await store.query(
        `SELECT DISTINCT ?op WHERE {
          VALUES ?name { ${names.slice(at, at + NAMES_PER_REQUEST).join(' ')} }
          GRAPH <${metaGraph}> {
            ?op <${DKG}${predicate}> ?name ; <${DKG}publishedAt> ?ts .
          }
          FILTER(?ts < "${cutoff}"^^<http://www.w3.org/2001/XMLSchema#dateTime>)
        }`,
        { source: 'agent.openPublishes.expiredShares' },
      );
      if (result.type !== 'bindings') throw new Error(`The shares in use of <${metaGraph}> cannot be read`);
      for (const { op } of result.bindings) if (op && isSafeIri(op)) found.add(op);
    }
  };
  await ask('shareOperationId', [...new Set(open.shareOperationIds)].map(sparqlString));
  await ask('kaUal', [...new Set(open.assets)].filter(isSafeIri).map(sparqlIri));
  return [...found];
}

/** SPARQL that binds `?unsettled` when a transaction of the asset is kept, also one that is over. */
export const unsettledTransactionPattern = (kaUal: string): string =>
  `{ GRAPH <${UNCONFIRMED_PUBLISHES_GRAPH}> { ?unsettled <${UNCONFIRMED_PUBLISH_UAL}> ${sparqlString(kaUal)} } }`;
