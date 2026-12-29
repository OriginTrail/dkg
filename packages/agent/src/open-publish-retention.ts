// SPDX-License-Identifier: Apache-2.0

/**
 * Shares that a publish still needs. The clean-up of shared memory leaves an
 * expired share in place while this node publishes the asset, while a queued
 * publish of the share is unfinished, and while a transaction of the asset is
 * not settled. Its content is what the node records as published in the end.
 */

import { sparqlIri, isSafeIri } from '@origintrail-official/dkg-core';
import { unfinishedPublishPattern } from '@origintrail-official/dkg-publisher';
import { UNCONFIRMED_PUBLISHES_GRAPH, UNCONFIRMED_PUBLISH_UAL } from './late-publish-record.js';

const DKG = 'http://dkg.io/ontology/';

/**
 * SPARQL group-body conditions, each of which holds when an open publish needs
 * the share operation `opVar` of `metaGraph`. `publishing` are the assets that
 * this node publishes right now. The operation's own row is read first, and what
 * needs it is asked for in an `EXISTS` of its own: joined in one group, Oxigraph
 * goes through the rows of all operations for each expired one. The comparison
 * sits at the group level (see storage-ack-retention.ts).
 */
export function openPublishPatterns({ metaGraph, opVar, suffix, publishing }: Readonly<{
  metaGraph: string;
  opVar: string;
  suffix: string;
  publishing: readonly string[];
}>): string[] {
  const [id, ka, tx, ual] = ['OpId', 'Ka', 'Tx', 'Ual'].map(name => `?openPublish${name}${suffix}`);
  const running = publishing.filter(isSafeIri);
  return [
    `GRAPH <${metaGraph}> { ${opVar} <${DKG}shareOperationId> ${id} }
    FILTER EXISTS { ${unfinishedPublishPattern(id!, suffix)} }`,
    `GRAPH <${metaGraph}> { ${opVar} <${DKG}kaUal> ${ka} }
    FILTER EXISTS { GRAPH <${UNCONFIRMED_PUBLISHES_GRAPH}> { ${tx} <${UNCONFIRMED_PUBLISH_UAL}> ${ual} }
      FILTER(STR(${ka}) = STR(${ual})) }`,
    ...(running.length === 0 ? [] : [`GRAPH <${metaGraph}> { ${opVar} <${DKG}kaUal> ${ka} }
    FILTER(${ka} IN (${running.map(sparqlIri).join(', ')}))`]),
  ];
}
