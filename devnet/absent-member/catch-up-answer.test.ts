// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { catchUpProblem, nodeKnowsItIsOut } from './catch-up-answer';

const GRAPH = '0xabc/removal';
/** The answer on a node that knows of the removal, with the fields that are read. */
const nothing = {
  ok: true, contextGraphIds: [GRAPH], peersAttempted: 0, totalInsertedTriples: 0, results: [] as unknown[],
  hostCatchup: { ranFallback: true, appliedTotal: 0, perContextGraph: [{ contextGraphId: GRAPH, peers: [{ peerId: 'core', denied: 'no' }] }] as unknown[] },
};
const problem = (status: number, json: unknown): string => catchUpProblem({ status, json }, GRAPH);

it('accepts a catch-up that ran to its end and brought nothing', () => {
  expect(problem(200, nothing)).toBe('');
  expect(nodeKnowsItIsOut({ json: nothing })).toBe(true);
});

it('does not take an error, or no answer, for a catch-up', () => {
  for (const status of [0, 400, 404, 500, 503]) {
    expect(problem(status, { error: 'no' }), `HTTP ${status}`).not.toBe('');
    expect(problem(status, nothing), `HTTP ${status}`).not.toBe('');
  }
  // Without a connection the route answers 200 and asks nobody.
  expect(problem(200, { contextGraphIds: [GRAPH], peersAttempted: 0, results: [], hint: 'No connected peers' })).not.toBe('');
  expect(problem(200, { ...nothing, hostCatchup: { ...nothing.hostCatchup, perContextGraph: [{ error: 'broken' }] } })).not.toBe('');
  expect(problem(200, { ...nothing, contextGraphIds: ['0xabc/other'] })).not.toBe('');
});

it('does not accept a catch-up that brought something', () => {
  expect(problem(200, { ...nothing, totalInsertedTriples: 1 })).not.toBe('');
});

it('tells a node that knows of the removal from one that asked a member, or could not ask', () => {
  expect(nodeKnowsItIsOut({ json: { ...nothing, results: [{ peerId: 'curator', insertedTriples: 0 }] } })).toBe(false);
  expect(nodeKnowsItIsOut({ json: { ...nothing, hint: 'Nobody could be asked' } })).toBe(false);
});
