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
import { pathToFileURL } from 'node:url';
import { bare, checkRun, devnetFromEnv, until } from '../devnet-check-run.mjs';
import { shareOne } from '../devnet-publish-one.mjs';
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

/** `writer` shares one asset; after how many seconds each reader shows it. Throws with every reader that doesn't. */
export async function shareArrives({ devnet, writer, readers, contextGraphId, seconds, share = shareOne, everyMs }) {
  const name = `share-arrives-${writer}-${Date.now()}`, subject = `urn:devnet:${name}`;
  await share({ client: await devnet.client(writer), contextGraphId, name });
  const since = Date.now();
  const seen = await Promise.all(readers.map(async reader => {
    try {
      await until(async () => {
        const { rows, error } = await devnet.rows(reader, { contextGraphId, view: 'shared-working-memory',
          sparql: `SELECT DISTINCT ?o WHERE { <${subject}> ?p ?o }` });
        const values = rows?.map(row => bare(row.o).replace(/^"|"$/g, ''));
        return { ok: values?.length === 1 && values[0] === name, why: error ?? `[${values.join(', ')}]` };
      }, seconds, everyMs);
      return { text: `node ${reader} ${Math.round((Date.now() - since) / 1000)}s` };
    } catch (error) {
      return { failed: true, text: `node ${reader} ${error.message}` };
    }
  }));
  const text = seen.map(entry => entry.text).join(', ');
  if (readers.length === 0 || seen.some(entry => entry.failed)) throw new Error(text || `no node follows ${contextGraphId}`);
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
      () => shareArrives({ devnet, writer, readers, contextGraphId, seconds }));
  }
  process.exitCode = finish();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
