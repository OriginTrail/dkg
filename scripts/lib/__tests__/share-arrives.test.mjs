// Whether a share reaches the other nodes (scripts/lib/qa/share-arrives.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { followersOf, shareArrives } from '../qa/share-arrives.mjs';

const GRAPH = 'devnet-test';

/**
 * `shows` gives, per reader, the answers to its reads in turn; the last one repeats. `applied` gives, per reader, the
 * versions of the graph's list that it has applied before the share, and those that its log names from then on.
 */
function run(shows, applied) {
  const shared = [], asked = {};
  const devnet = {
    client: async node => ({ node }),
    rows: async (node, query) => {
      assert.deepEqual([query.contextGraphId, query.view], [GRAPH, 'shared-working-memory']);
      const answers = shows[node], turn = asked[node] = (asked[node] ?? -1) + 1;
      return answers[Math.min(turn, answers.length - 1)](shared[0].name);
    },
    logSince: (node, offset) => {
      assert.equal(offset, 0);
      const line = version => `2026-12-25 10:00:00 [DKGAgent] RFC-64 catalog head applied cg=${GRAPH} version=${version} from=abcdefgh\n`;
      const { before, after } = applied[node];
      return `${line(99).replace(GRAPH, `${GRAPH}-2`)}started\n${[...before, ...(shared.length > 0 ? after : [])].map(line).join('')}`;
    },
  };
  const share = async ({ client, contextGraphId, name }) => { shared.push({ node: client.node, contextGraphId, name }); };
  return { shared, asked, result: shareArrives({ devnet, writer: 2, readers: Object.keys(shows).map(Number), contextGraphId: GRAPH, seconds: 0.2, everyMs: 10, share, listed: applied !== undefined }) };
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

test('with the list asked for, a reader also has to apply one that is newer than all before', async () => {
  const lists = after => ({ 1: { before: [3, 7, 5], after }, 3: { before: [], after: [1] } });
  assert.match(await run({ 1: [it], 2: [it], 3: [it] }, lists([8])).result, /^node 1 \d+s, node 2 \d+s, node 3 \d+s$/);
  // The same list once more, or an older one, does not say that the share is on it. The writer (2) is not asked.
  await assert.rejects(run({ 1: [it], 2: [it], 3: [it] }, lists([7, 6])).result, /^Error: node 1 not within .*share-arrives.*, and no list newer than version 7, node 2 0s, node 3 0s$/);
  await assert.rejects(run({ 1: [nothing], 3: [it] }, lists([8])).result, /node 1 not within .*\[\]/);
});

test('the readers are the nodes that say they follow the graph', async () => {
  const listing = graphs => ({ status: 200, text: JSON.stringify({ contextGraphs: graphs }) });
  const answers = { 1: listing([{ id: GRAPH, subscribed: true }]), 2: listing([{ id: GRAPH, subscribed: false }]), 10: listing([{ id: GRAPH, subscribed: true }]) };
  const devnet = { nodeNumbers: () => Object.keys(answers).map(Number).reverse(), api: async node => answers[node] };
  assert.deepEqual(await followersOf(devnet, GRAPH), [1, 10]);
  answers[2] = { status: 0, text: '' };
  await assert.rejects(followersOf(devnet, GRAPH), /whether node 2 follows devnet-test can't be told: no answer/);
});

test('delivery alone is insufficient when checking the lifecycle of a new seal', async () => {
  const original = '0x' + '11'.repeat(20);
  const temporary = '0x' + 'aa'.repeat(20);
  let name;
  const check = expectedLifecycle => shareArrives({
    writer: 2, readers: [3], contextGraphId: GRAPH, seconds: 1, expectedLifecycle,
    share: async asset => { name = asset.name; },
    devnet: {
      client: async () => ({}),
      rows: async () => it(name),
      stored: (node, pattern) => {
        assert.equal(node, 2);
        assert.ok(pattern.includes('/' + name + '"'));
        assert.ok(pattern.includes('assertedAtKav10Address'));
        assert.ok(pattern.includes('devnet-test/_meta'));
        return !pattern.includes('LCASE') || pattern.includes(original) ? 1 : 0;
      },
    },
  });
  await assert.rejects(check(temporary), /exactly one seal/);
  assert.match(await check(original), /node 3/);
});
