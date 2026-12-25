// What the read-graph suite calculates itself (scripts/lib/qa/read-graphs.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkVerdict, createScene, difference, line, made, markedWhileStopping, named, storeUpdateUrl, withQuery, withReadGraphs } from '../qa/read-graphs.mjs';

const VM = 'verifiable-memory', SWM = 'shared-working-memory';

test('a merged answer joins across the assets of one layer, a per-asset one only inside an asset', () => {
  const scene = createScene('urn:t:');
  scene.put('makers', VM, [named('ada', 'Ada')]);
  scene.put('products', VM, [made('p1', 'ada'), made('p2', 'dora')]);
  scene.put('kit', VM, [made('p1', 'ada'), made('p3', 'cole'), named('cole', 'Cole')]);
  scene.put('shared', SWM, [named('dora', 'Dora')]);
  assert.deepEqual(scene.expected(VM, 'merged'), {
    statements: ['ada is named Ada', 'p1 made by ada', 'p2 made by dora', 'p3 made by cole', 'cole is named Cole'],
    joined: ['p1 from Ada', 'p3 from Cole'],
  });
  assert.deepEqual(scene.expected(VM, 'per-asset').joined, ['p3 from Cole']);
  // A statement of two assets goes with the second one, and a new version replaces the old.
  scene.put('products', VM, []);
  assert.ok(scene.expected(VM, 'merged').statements.includes('p1 made by ada'));
  scene.put('kit', VM, []);
  assert.deepEqual(scene.expected(VM, 'merged').statements, ['ada is named Ada']);
});

test('a sub-graph shows its own assets, and the whole graph shows them too', () => {
  const scene = createScene('urn:t:');
  scene.put('makers', SWM, [named('ada', 'Ada')]);
  scene.put('inside', SWM, [made('p1', 'ada')], 'parts');
  assert.deepEqual(scene.expected(SWM, 'merged', 'parts'), { statements: ['p1 made by ada'], joined: [] });
  assert.deepEqual(scene.expected(SWM, 'merged').joined, ['p1 from Ada']);
});

test('the answer of a node is read in the form of the calculated rows', () => {
  const scene = createScene('urn:t:'), facts = [made('p1', 'ada'), named('ada', 'Ada')];
  const rows = scene.quads(facts).map(({ subject, predicate, object }) => ({ s: subject, p: `<${predicate}>`, o: object }));
  assert.deepEqual(scene.read('statements', rows), facts.map(line));
  assert.deepEqual(scene.read('joined', [{ product: '<urn:t:p1>', name: { type: 'literal', value: 'Ada' } }]), ['p1 from Ada']);
  assert.deepEqual(facts.map(scene.triple), ['<urn:t:p1> <https://schema.org/manufacturer> <urn:t:ada>', '<urn:t:ada> <https://schema.org/name> "Ada"']);
});

test('a difference names both sides, and copies count only where they must not be', () => {
  assert.equal(difference(['a', 'b'], ['b', 'a']), '');
  assert.equal(difference(['a', 'b'], ['b', 'c']), 'missing [a], too many [c]');
  assert.equal(difference(['a'], ['a', 'a']), '');
  assert.equal(difference(['a'], ['a', 'a'], { copies: true }), 'too many [a]');
  assert.equal(difference(['a'], []), 'missing [a]');
});

test('the settings of a node change only for the given graphs, and go back to what they were', () => {
  const plain = { apiPort: 9202 };
  const layers = { [VM]: 'build', [SWM]: 'build' };
  assert.deepEqual(withReadGraphs(plain, ['g'], 'build'), { apiPort: 9202, query: { readGraphs: { contextGraphs: { g: { layers } } } } });
  const query = { viewSemantics: 'per-asset', readGraphs: { default: 'off', contextGraphs: { other: 'serve' } } };
  const changed = withReadGraphs({ ...plain, query }, ['g'], 'build');
  assert.deepEqual(changed.query, { viewSemantics: 'per-asset', readGraphs: { default: 'off', contextGraphs: { other: 'serve', g: { layers } } } });
  assert.deepEqual(withQuery(changed, query), { ...plain, query });
  assert.deepEqual(withQuery(changed, undefined), plain);
});

test('only a read graph that was compared and is equal counts as consistent', () => {
  const answer = (status, ...results) => ({ status, json: { results: results.map(([readGraph, outcome, direction]) => ({ readGraph, outcome, direction })) } });
  assert.equal(checkVerdict(answer(0, ['a', 'consistent'], ['b', 'consistent']), ['a', 'b']).ok, true);
  for (const outcome of ['skipped', 'interrupted']) assert.equal(checkVerdict(answer(0, ['a', outcome]), ['a']).ok, false);
  assert.match(checkVerdict(answer(0), ['a']).why, /not checked a/);
  assert.equal(checkVerdict(answer(0, ['a', 'consistent']), []).ok, false);
  assert.equal(checkVerdict({ status: 1, json: null }, ['a']).ok, false);
  const found = checkVerdict(answer(1, ['a', 'consistent'], ['b', 'mismatch', 'unheld']), ['a']);
  assert.deepEqual([found.ok, found.mismatches.map(({ readGraph, direction }) => [readGraph, direction])], [false, [['b', 'unheld']]]);
  assert.throws(() => checkVerdict(answer(0, ['a', 'mismatch']), ['a']), /exits 0 with 1 mismatches/);
  assert.throws(() => checkVerdict(answer(1, ['a', 'consistent']), ['a']), /exits 1 with 0 mismatches/);
});

test('a build after a restart is explained only by a mark that the node made during that stop', () => {
  const stop = '[10:30:55] Shutting down...', start = '[10:31:03] Starting DKG core node "devnet-node-2"...';
  const mark = reason => `[read-graph] Marked dirty, to be rebuilt (${reason}): <did:a>, <did:b>`;
  const back = mark('the store went back to an earlier state');
  const log = (...lines) => lines.join('\n');
  assert.equal(markedWhileStopping(log('x', stop, back, start), 'did:b'), true);
  assert.equal(markedWhileStopping(log('x', stop, back, start), 'did:c'), false);
  assert.equal(markedWhileStopping(log('x', stop, start), 'did:a'), false);
  assert.equal(markedWhileStopping(log('x', stop, mark('a write failed'), start), 'did:a'), false);
  // A store that ends before or after the stop is another matter.
  assert.equal(markedWhileStopping(log(back, stop, start), 'did:a'), false);
  assert.equal(markedWhileStopping(log('x', stop, start, back), 'did:a'), false);
  assert.equal(markedWhileStopping(back, 'did:a'), false);
});

test('each kind of store has its address for updates, and only a local one', () => {
  assert.equal(storeUpdateUrl({ backend: 'oxigraph-server', options: { port: 7902 } }), 'http://127.0.0.1:7902/update');
  assert.equal(storeUpdateUrl({ backend: 'blazegraph', options: { url: 'http://127.0.0.1:9999/sparql' } }), 'http://127.0.0.1:9999/sparql');
  assert.equal(storeUpdateUrl({ backend: 'sparql-http', options: { updateEndpoint: 'http://localhost:7/update' } }), 'http://localhost:7/update');
  assert.throws(() => storeUpdateUrl({ backend: 'blazegraph', options: { url: 'http://192.0.2.1/sparql' } }), /no local update address/);
  assert.throws(() => storeUpdateUrl(undefined), /no local update address/);
});
