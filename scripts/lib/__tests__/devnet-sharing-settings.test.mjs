// What the sharing-settings suite reads out of files and answers (scripts/lib/devnet-sharing-settings.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { membersBack, sharedCopies, textOf, waysTo } from '../devnet-sharing-settings.mjs';

test('the text of a literal is the same from a cell, a plain term and one with a type or a language', () => {
  const text = 'one "two"\nthree \\ ü';
  for (const cell of [text, { type: 'literal', value: text }, JSON.stringify(text), `${JSON.stringify(text)}@de`,
    `${JSON.stringify(text)}^^<http://www.w3.org/2001/XMLSchema#string>`]) assert.equal(textOf(cell), text);
  assert.equal(textOf('""'), '');
  assert.equal(textOf(undefined), '');
});

test('only the copies in shared memory count, whatever the text says', () => {
  const graph = 'did:dkg:context-graph:g', line = (subject, object, place) => `<${subject}> <urn:p> ${object} <${graph}/${place}> .`;
  const file = [
    line('urn:a', '"in the graph <did:x/_shared_memory/1> ."', '_working_memory/1'),
    line('urn:a', '"shared"', '_shared_memory/0xabc/1'),
    line('urn:a', '"sha256:00"^^<urn:ref>', '_shared_memory'),
    line('urn:a', '"about it"', '_shared_memory_meta'),
    line('urn:a', '"published"', '_verifiable_memory/1'),
    line('urn:ab', '"another subject"', '_shared_memory'),
    '',
  ].join('\n');
  assert.deepEqual(sharedCopies(file, 'urn:a'), [
    { predicate: 'urn:p', object: '"shared"', graph: `${graph}/_shared_memory/0xabc/1` },
    { predicate: 'urn:p', object: '"sha256:00"^^<urn:ref>', graph: `${graph}/_shared_memory` },
  ]);
  assert.deepEqual(sharedCopies(file, 'urn:c'), []);
});

test('a connection over a relay is told apart from a direct one', () => {
  const connections = [
    { peerId: 'B', remoteAddr: '/ip4/127.0.0.1/tcp/1/p2p/R/p2p-circuit/p2p/B' },
    { peerId: 'B', remoteAddr: '/ip4/127.0.0.1/tcp/2/p2p/B' },
    { peerId: 'C', remoteAddr: '/ip4/127.0.0.1/tcp/3/p2p/C' },
    { peerId: 'D', remoteAddr: '/ip4/127.0.0.1/tcp/4/p2p-circuit' },
  ];
  assert.deepEqual(waysTo(connections, 'B'), ['R', 'direct']);
  assert.deepEqual(waysTo(connections, 'D'), ['/ip4/127.0.0.1/tcp/4/p2p-circuit']);
  assert.deepEqual(waysTo(connections, 'E'), []);
});

test('the members a run has set go back, those it has not set stay as they are now', () => {
  const before = { relay: 'one', store: { backend: 'x' } };
  const now = { relay: 'two', store: { backend: 'x', changelog: true }, corsOrigins: ['p'], added: 1 };
  assert.deepEqual(membersBack(now, before, ['relay', 'store', 'corsOrigins']), { relay: 'one', store: { backend: 'x' }, added: 1 });
  assert.deepEqual(now.relay, 'two');
});
