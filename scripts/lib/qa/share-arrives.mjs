#!/usr/bin/env node
// Whether what a node shares still reaches the others, for a probe that may
// have held it up:
//
//   node scripts/lib/qa/share-arrives.mjs <node>...
//
// Each node named shares one new asset. Every node of the devnet that follows
// the graph, or each of READERS ("5 6") where the suite knows who has to get
// it, has to show exactly that asset in its shared memory within ARRIVE_SEC
// (150). DEVNET_DIR, API_PORT_BASE and CONTEXT_GRAPH (devnet-test) as in the
// probes.
//
// In a private graph a share is also sent straight to the members that are
// online, which hides that the author's signed list is held up; a member that
// is away gets the share from the list alone. With LISTED=1 every other reader
// also has to apply a list of the graph that is newer than all it had before.
// It is for a graph where only the node named shares.
import { bare, checkRun, devnetFromEnv, until } from '../devnet-check-run.mjs';
import { shareOne } from '../devnet-publish-one.mjs';
import { startedDirectly } from '../started-directly.mjs';
import { subscriptionState } from './context-graph-listing.mjs';

/** The nodes that follow the graph. A node that doesn't say whether it does is no reader to leave out, but an error. */
export async function followersOf(devnet, contextGraphId) {
  const following = [];
  for (const node of devnet.nodeNumbers().sort((a, b) => a - b)) {
    const { status, text } = await devnet.api(node, 'GET', '/api/context-graph/list');
    const { state, reason } = subscriptionState(status, text, contextGraphId);
    if (state === 'unknown') throw new Error(`whether node ${node} follows ${contextGraphId} can't be told: ${reason}`);
    if (state === 'following') following.push(node);
  }
  return following;
}

/** The newest version of one of the graph's lists that the node says it has applied, 0 for none. */
function newestList(devnet, node, contextGraphId) {
  const applied = devnet.logSince(node, 0).split('\n').map(line => line.split(`RFC-64 catalog head applied cg=${contextGraphId} version=`)[1]);
  return Math.max(0, ...applied.filter(Boolean).map(rest => Number.parseInt(rest, 10)));
}

/**
 * `writer` shares one asset; after how many seconds each reader shows it and, when `listed`, has applied a newer list.
 * Throws with every reader that doesn't.
 */
export async function shareArrives({ devnet, writer, readers, contextGraphId, seconds, listed = false, share = shareOne, everyMs, expectedLifecycle }) {
  const name = `share-arrives-${writer}-${Date.now()}`, subject = `urn:devnet:${name}`;
  const listOf = reader => (listed && reader !== writer ? newestList(devnet, reader, contextGraphId) : undefined);
  const before = new Map(readers.map(reader => [reader, listOf(reader)]));
  await share({ client: await devnet.client(writer), contextGraphId, name });
  const since = Date.now();
  const seen = await Promise.all(readers.map(async reader => {
    try {
      await until(async () => {
        const { rows, error } = await devnet.rows(reader, { contextGraphId, view: 'shared-working-memory',
          sparql: `SELECT DISTINCT ?o WHERE { <${subject}> ?p ?o }` });
        const values = rows?.map(row => bare(row.o).replace(/^"|"$/g, ''));
        const shown = values?.length === 1 && values[0] === name, list = listOf(reader);
        const newer = list === undefined || list > before.get(reader);
        return { ok: shown && newer, why: `${error ?? `[${values.join(', ')}]`}${newer ? '' : `, and no list newer than version ${list}`}` };
      }, seconds, everyMs);
      return { text: `node ${reader} ${Math.round((Date.now() - since) / 1000)}s` };
    } catch (error) {
      return { failed: true, text: `node ${reader} ${error.message}` };
    }
  }));
  const text = seen.map(entry => entry.text).join(', ');
  if (readers.length === 0 || seen.some(entry => entry.failed)) throw new Error(text || `no node follows ${contextGraphId}`);
  if (expectedLifecycle !== undefined) {
    if (!/^0x[0-9a-f]{40}$/i.test(expectedLifecycle)) throw new Error('invalid expected lifecycle address');
    // Check the author's own signed assertion for this exact generated name.
    // The shared-memory view only proves delivery of the content.
    const graph = `did:dkg:context-graph:${contextGraphId}`;
    const seal = `?assertion <http://dkg.io/ontology/assertedAtKav10Address> ?contract ;
      <http://dkg.io/ontology/kaUal> ?ual .
      FILTER(STR(?g) = ${JSON.stringify(graph + '/_meta')} &&
        STRSTARTS(STR(?assertion), ${JSON.stringify(graph + '/assertion/')}) &&
        STRENDS(STR(?assertion), ${JSON.stringify('/' + name)}))`;
    if (devnet.stored(writer, seal) !== 1 ||
        devnet.stored(writer, `${seal} FILTER(LCASE(STR(?contract)) = "${expectedLifecycle.toLowerCase()}")`) !== 1) {
      throw new Error(`node ${writer}: ${name} does not have exactly one seal for ${expectedLifecycle}`);
    }
  }
  return text;
}

async function main(writers) {
  const named = (process.env.READERS ?? '').split(' ').filter(Boolean);
  if (writers.length === 0 || [...writers, ...named].some(node => !/^\d+$/.test(node))) throw new Error('usage: share-arrives.mjs <node>...');
  const seconds = Number(process.env.ARRIVE_SEC || 150), contextGraphId = process.env.CONTEXT_GRAPH || 'devnet-test';
  const devnet = devnetFromEnv(), { check, finish } = checkRun();
  const readers = named.length > 0 ? named.map(Number) : await followersOf(devnet, contextGraphId);
  for (const writer of writers.map(Number)) {
    await check(`a share of node ${writer} reaches the nodes ${readers.join(', ')}`,
      () => shareArrives({ devnet, writer, readers, contextGraphId, seconds, listed: process.env.LISTED === '1', expectedLifecycle: process.env.EXPECTED_LIFECYCLE }));
  }
  process.exitCode = finish();
}
if (startedDirectly(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
