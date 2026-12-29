// SPDX-License-Identifier: Apache-2.0
import { formatSparqlTerm } from '@origintrail-official/dkg-core';
import { ATOMIC_GRAPH_REPLACE_STAGING_PREFIX, type TripleStore } from '@origintrail-official/dkg-storage';

/** A graph of the node's own, which no list of graphs shows. */
const TRIAL_GRAPH = `${ATOMIC_GRAPH_REPLACE_STAGING_PREFIX}trial`;
const TRIAL = 'urn:dkg:internal:trial';

/**
 * Whether the store takes these literals, by default a single plain one. Fails
 * when it does not. One request writes them and takes them away again, so that
 * nothing stays, also when the answer is late or never comes.
 */
export async function tryToWrite(store: Pick<TripleStore, 'update'>, literals: readonly string[] = ['"trial"']): Promise<void> {
  if (!store.update) throw new Error('This store has no way to try a write');
  const rows = literals.map((literal) => `<${TRIAL}> <${TRIAL}> ${formatSparqlTerm(literal, { position: 'object' })} .`);
  await store.update(`INSERT DATA { GRAPH <${TRIAL_GRAPH}> { ${rows.join('\n')} } };\nDROP SILENT GRAPH <${TRIAL_GRAPH}>`, {
    priority: 'background', source: 'agent.swmRecovery.trialWrite', touchedGraphs: [TRIAL_GRAPH], writtenGraphs: [TRIAL_GRAPH],
  });
}
