import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../../../devnet/public-cg-sync-proof/proof.mjs', import.meta.url), 'utf8');
const readers = [/^async function sparql\([\s\S]*?^\}/m, /^async function readSubject\([\s\S]*?^\}/m]
  .map(pattern => source.match(pattern)?.[0]);

test('the public-graph proof names the context graph in every read', async () => {
  assert.ok(readers.every(Boolean), 'execute the proof\'s own readers');
  const asked = [];
  const api = async (node, path, request) => {
    asked.push({ node, path, ...request.body });
    return { ok: true, json: { result: { bindings: [{ g: 'g', p: 'p', o: 'o' }] } } };
  };
  const readSubject = new Function('api', `${readers.join('\n')}\nreturn readSubject;`)(api);
  assert.deepEqual(await readSubject(2, 'token', 'owner/graph', 'urn:s', '_verifiable_memory'), [{ g: 'g', p: 'p', o: 'o' }]);
  const [{ sparql, ...rest }] = asked;
  assert.deepEqual(rest, { node: 2, path: '/api/query', contextGraphId: 'owner/graph', includeContextGraphPartitions: true });
  assert.match(sparql, /GRAPH \?g \{ <urn:s> \?p \?o \} FILTER\(CONTAINS\(STR\(\?g\), "_verifiable_memory"\)\)/);
  // No read goes around those two.
  assert.equal(source.match(/\/api\/query'/g).length, 1);
});
