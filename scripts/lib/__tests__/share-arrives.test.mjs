// Whether a share reaches the other nodes (scripts/lib/qa/share-arrives.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { followersOf, shareArrives } from '../qa/share-arrives.mjs';

const GRAPH = 'devnet-test';

/** `shows` gives, per reader, the answers to its reads in turn; the last one repeats. */
function run(shows) {
  const shared = [], asked = {};
  const devnet = {
    client: async node => ({ node }),
    rows: async (node, query) => {
      assert.deepEqual([query.contextGraphId, query.view], [GRAPH, 'shared-working-memory']);
      const answers = shows[node], turn = asked[node] = (asked[node] ?? -1) + 1;
      return answers[Math.min(turn, answers.length - 1)](shared[0].name);
    },
  };
  const share = async ({ client, contextGraphId, name }) => { shared.push({ node: client.node, contextGraphId, name }); };
  return { shared, asked, result: shareArrives({ devnet, writer: 2, readers: Object.keys(shows).map(Number), contextGraphId: GRAPH, seconds: 0.2, everyMs: 10, share }) };
}
const it = name => ({ rows: [{ o: `"${name}"` }] });
const nothing = () => ({ rows: [] });
const refused = () => ({ error: 'HTTP 503' });

test('a share has arrived when every reader shows it, also after a wait or a refused read', async () => {
  const { shared, asked, result } = run({ 1: [nothing, it], 2: [it], 3: [refused, it] });
  assert.match(await result, /^node 1 \d+s, node 2 \d+s, node 3 \d+s$/);
  assert.deepEqual(shared.map(({ node, contextGraphId }) => [node, contextGraphId]), [[2, GRAPH]]);
  assert.deepEqual(asked, { 1: 1, 2: 0, 3: 1 });
});

test('every reader that does not show exactly the asset is named, with what it said last', async () => {
  await assert.rejects(run({ 1: [it], 3: [nothing], 4: [refused] }).result, /node 1 0s, node 3 not within .*\[\], node 4 not within .*HTTP 503/);
  await assert.rejects(run({ 1: [name => ({ rows: [{ o: `"${name}"` }, { o: '"more"' }] })] }).result, /node 1 not within .*more\]/);
  await assert.rejects(run({}).result, /no node follows devnet-test/);
});

test('the readers are the nodes that say they follow the graph', async () => {
  const listing = graphs => ({ status: 200, text: JSON.stringify({ contextGraphs: graphs }) });
  const answers = { 1: listing([{ id: GRAPH, subscribed: true }]), 2: listing([{ id: GRAPH, subscribed: false }]), 10: listing([{ id: GRAPH, subscribed: true }]) };
  const devnet = { nodeNumbers: () => Object.keys(answers).map(Number).reverse(), api: async node => answers[node] };
  assert.deepEqual(await followersOf(devnet, GRAPH), [1, 10]);
  answers[2] = { status: 0, text: '' };
  await assert.rejects(followersOf(devnet, GRAPH), /whether node 2 follows devnet-test can't be told: no answer/);
});
