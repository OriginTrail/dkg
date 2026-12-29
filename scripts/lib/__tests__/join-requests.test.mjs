// The join requests a curator's node logs (scripts/lib/qa/join-requests.mjs).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { JOIN_LOG, joinRequestsIn } from '../qa/join-requests.mjs';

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

const agentFile = file => new URL(`../../../packages/agent/src/${file}`, import.meta.url);
const agentSource = file => readFileSync(agentFile(file), 'utf8');

test('the node still writes the line this reads', () => {
  const source = agentSource('dkg-agent-lifecycle.ts');
  assert.ok(source.includes('`PROTOCOL_JOIN_REQUEST from ${peerTag} for "${contextGraphId}": accepted for admission processing for ${delegation.agentAddress}`'));
});

// These lines came to the node with #4525.
const skip = !existsSync(agentFile('listed-member-join.ts')) && 'this node has no join of listed members yet (#4525)';
test('the node still writes the other lines that the check of a listed member waits for', { skip }, () => {
  // As the source has them, with the place of the graph's name, which the check looks for in the same line.
  const written = {
    decidedAgainst: ['dkg-agent-join.ts', '`Join request rejected for "${input.contextGraphId}"`'],
    notAskingAgain: ['listed-member-join.ts', '`The curator of private context graph "${contextGraphId}" rejected the join request of agent `'],
    nobodyAnswered: ['listed-member-join.ts', '`no node of the curator answered (${asked} asked). If '],
    keyLookup: ['sync/on-demand-agents-phonebook.ts', '`On-demand agents phonebook fetch: trigger=${trigger} `'],
  };
  assert.deepEqual(Object.keys(written).sort(), Object.keys(JOIN_LOG).sort());
  for (const [name, [file, text]] of Object.entries(written)) {
    const source = agentSource(file);
    assert.ok(source.includes(text), `${file} no longer has ${text}`);
    assert.ok(text.replace('${trigger}', 'share-recipient').includes(JOIN_LOG[name]), `${name} is not part of ${text}`);
  }
  assert.ok(agentSource('listed-member-join.ts').includes('`Context graph "${contextGraphId}": its listed member has not joined yet, ${outcome.reason}. `'));
  // What the node calls a fetch for a member's missing key. The list of these names may be kept in another file.
  assert.ok(agentSource('sync/on-demand-agents-phonebook.ts').includes("'share-recipient'"));
});
