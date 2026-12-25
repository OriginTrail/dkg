// The join requests a curator's node logs (scripts/lib/qa/join-requests.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { joinRequestsIn } from '../qa/join-requests.mjs';

const wallet = `0x${'aB'.repeat(20)}`, agent = `0x${'1c'.repeat(20)}`;
const graph = `${wallet}/plans`;
const line = text => `2026-01-02 03:04:05 system 59f03a70-bb44-4716-9c01-fb2895ad4df3 [DKGAgent] ${text}`;
const taken = id => line(`PROTOCOL_JOIN_REQUEST from gPLNMb77 for "${id}": accepted for admission processing for ${agent}`);

test('every request for the graph counts, taken or turned away, and no other line', () => {
  const log = [
    taken(graph),
    line(`Forwarded join request for "${graph}" from ${agent}: 1 curator(s) received (direct)`),
    line(`PROTOCOL_JOIN_REQUEST from Qx81Yz02 for "${graph}": rejected — unknown CG [WARN]`),
    line('PROTOCOL_JOIN_REQUEST from gPLNMb77: rejected — missing fields (contextGraphId=false agentAddress=true signature=true) [WARN]'),
    line(`Stored pending join request from ${agent} for "${graph}"`),
    taken(graph),
  ].join('\n');
  assert.deepEqual(joinRequestsIn(log, graph), [
    { from: 'gPLNMb77', agentAddress: agent },
    { from: 'Qx81Yz02', agentAddress: null },
    { from: 'gPLNMb77', agentAddress: agent },
  ]);
});

test('a graph whose name only begins or ends the same is another graph', () => {
  const log = [taken(`${graph}-2`), taken(`x${graph}`), taken(graph.toLowerCase())].join('\n');
  assert.deepEqual(joinRequestsIn(log, graph), []);
  assert.equal(joinRequestsIn(log, `${graph}-2`).length, 1);
  assert.deepEqual(joinRequestsIn('', graph), []);
});

test('the node still writes the line this reads', () => {
  const source = readFileSync(new URL('../../../packages/agent/src/dkg-agent-lifecycle.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('`PROTOCOL_JOIN_REQUEST from ${peerTag} for "${contextGraphId}": accepted for admission processing for ${delegation.agentAddress}`'));
});
