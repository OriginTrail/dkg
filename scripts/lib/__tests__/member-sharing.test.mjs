import assert from 'node:assert/strict';
import test from 'node:test';
import { classify } from '../qa/known-gaps.mjs';
import {
  caseVerdicts, connectionsObservation, describe, foldRead, foldSubscription, freshSubscription, inScope, judgeHeld,
  judgeLink, judgeTopology, literalText, pairHeld, pairResult, sharedMemoryScope, subscriptionResults,
  workerEnds, workersThatLeft,
} from '../qa/member-sharing.mjs';

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const LABEL = 'urn:issue3251:label';
const written = { predicate: LABEL, value: 'owner live root (7)' };

test('a literal cell is read in each form the query API answers, and nothing else passes for a text', () => {
  assert.equal(literalText('"owner live root (7)"'), 'owner live root (7)');
  assert.equal(literalText(`"owner live root (7)"^^<${XSD}string>`), 'owner live root (7)');
  assert.equal(literalText('"owner live root (7)"@en'), 'owner live root (7)');
  assert.equal(literalText('"owner live root (7)"@en-GB'), 'owner live root (7)');
  assert.equal(literalText({ type: 'literal', value: 'owner live root (7)' }), 'owner live root (7)');
  assert.equal(literalText({ type: 'literal', value: 'x', datatype: `${XSD}string` }), 'x');
  assert.equal(literalText('""'), '');
  for (const cell of [
    'urn:issue3251:label', '<urn:issue3251:label>', '"unterminated', '"', `"7"^^<${XSD}integer>`, '"x"junk',
    { type: 'uri', value: 'urn:x' }, { type: 'bnode', value: 'b0' }, { type: 'literal', value: '7', datatype: `${XSD}integer` },
    { type: 'literal' }, null, undefined, 7,
  ]) assert.equal(literalText(cell), null, JSON.stringify(cell));
});

test('a write is held when its predicate is there and every value held for it is the written one', () => {
  assert.deepEqual(judgeHeld([], written), { held: false });
  assert.deepEqual(judgeHeld([{ p: 'urn:other', o: '"owner live root (7)"' }], written), { held: false });
  assert.deepEqual(judgeHeld([{ p: LABEL, o: '"owner live root (7)"' }], written), { held: true });
  assert.deepEqual(judgeHeld([{ p: `<${LABEL}>`, o: { type: 'literal', value: 'owner live root (7)' } }], written), { held: true });
  // The same value held twice (two graphs below the same shared memory) is still the one value.
  assert.deepEqual(judgeHeld([{ p: LABEL, o: '"owner live root (7)"' }, { p: LABEL, o: `"owner live root (7)"^^<${XSD}string>` }], written), { held: true });
});

test('a written value beside another value is not the write', () => {
  const both = judgeHeld([{ p: LABEL, o: '"owner live root (7)"' }, { p: LABEL, o: '"owner live root (8)"' }], written);
  assert.equal(both.held, false);
  assert.equal(both.different, '"owner live root (8)"');
  const typed = judgeHeld([{ p: LABEL, o: `"7"^^<${XSD}integer>` }], written);
  assert.deepEqual(typed, { held: false, different: 'a value that is not a text' });
});

test('the cross-partition read counts only the shared memory that was asked for', () => {
  const cg = '0xabc/issue-3251-public-20261015T080000Z-1';
  const root = sharedMemoryScope(cg, null);
  const sub = sharedMemoryScope(cg, 's');
  assert.equal(root, `did:dkg:context-graph:${cg}/_shared_memory`);
  assert.equal(sub, `did:dkg:context-graph:${cg}/s/_shared_memory`);
  assert.ok(inScope(root, root));
  assert.ok(inScope(`<${root}>`, root));
  assert.ok(inScope({ type: 'uri', value: `${root}/0xauthor/1` }, root), 'a graph below the shared memory, one per asset');
  assert.ok(inScope(`${sub}/0xauthor/1`, sub));
  assert.ok(!inScope(sub, root), 'a sub-graph is not the root');
  assert.ok(!inScope(`${sub}/0xauthor/1`, root));
  assert.ok(!inScope(root, sub));
  assert.ok(!inScope(`did:dkg:context-graph:${cg}/_shared_memory_meta`, root), 'not the bookkeeping graph beside it');
  assert.ok(!inScope(`did:dkg:context-graph:${cg}`, root), 'not the data graph');
  assert.ok(!inScope(`did:dkg:context-graph:${cg}-other/_shared_memory`, root), 'not another graph with a longer id');
});

test('the topology holds only on relayed links between a member and the owner and on no link between the members', () => {
  const judge = (total, relayed, expect) => judgeLink({ readable: true, total, relayed }, expect, 'node8', 'node7');
  const ok = { verdict: 'ok', problem: null };
  assert.deepEqual(judge(1, 1, 'relayed'), ok);
  assert.deepEqual(judge(2, 2, 'relayed'), ok);
  assert.deepEqual(judge(0, 0, 'relayed'), { verdict: 'missing', problem: 'node8 holds no connection to node7' });
  assert.deepEqual(judge(2, 1, 'relayed'), { verdict: 'direct', problem: 'node8 holds 1 direct connection(s) to node7' });
  assert.deepEqual(judge(0, 0, 'none'), ok);
  assert.deepEqual(judge(1, 1, 'none'), { verdict: 'forbidden', problem: 'node8 holds 1 connection(s) to node7' });
  // A list that could not be read says nothing, whichever answer was expected.
  for (const expect of ['relayed', 'none']) for (const link of [{ readable: false }, undefined]) {
    assert.deepEqual(judgeLink(link, expect, 'node8', 'node7'), { verdict: 'unreadable', problem: 'the connections of node8 could not be read' });
  }
});

test('a case passes only when something held and nothing failed; a case that never ran does not pass', () => {
  const cases = { 1: 'one', 2: 'two', 3: 'three', 4: 'four' };
  const { rows, failed } = caseVerdicts(cases, {
    1: { pass: 4, fail: [] },
    2: { pass: 3, fail: ['member1 -> member2 missing'] },
    3: { pass: 0, fail: [] },
  });
  assert.deepEqual(rows.map(row => [row.id, row.verdict, row.held, row.failed]),
    [['1', 'PASS', 4, 0], ['2', 'FAIL', 3, 1], ['3', 'NOT RUN', 0, 0], ['4', 'NOT RUN', 0, 0]]);
  assert.deepEqual(failed, ['2', '3', '4']);
  assert.deepEqual(caseVerdicts({ 1: 'one' }, { 1: { pass: 1, fail: [] } }).failed, []);
});

test('an expected failure of a known gap does not fail its case; any other failure still does', () => {
  const cases = { 7: 'seven', 8: 'eight', 9: 'nine', 10: 'ten' };
  const { rows, failed } = caseVerdicts(cases, {
    7: { pass: 13, fail: [], xfail: ['member1 holds no definition of registered'] },
    8: { pass: 0, fail: [], xfail: ['member2 lists registered as synced=false'] },
    9: { pass: 2, fail: ['member1 sub-graph write never reached member2'], xfail: ['member2 holds no definition'] },
    10: { pass: 1, fail: [], xfail: [], xpass: ['member1 lists registered as synced'] },
  });
  assert.deepEqual(rows.map(row => [row.id, row.verdict, row.held, row.failed, row.expected, row.unexpected]),
    [['7', 'PASS', 13, 0, 1, 0], ['8', 'PASS', 0, 0, 1, 0], ['9', 'FAIL', 2, 1, 1, 0], ['10', 'PASS', 1, 0, 0, 1]]);
  assert.deepEqual(failed, ['9']);
  // Findings without the newer lists still read as before.
  assert.deepEqual(caseVerdicts({ 1: 'one' }, { 1: { pass: 0, fail: [] } }).rows[0].verdict, 'NOT RUN');
});

test('each read keeps its own completion time, so a slow later read cannot discard a timely one', () => {
  const bound = { from: 0, boundMs: 60_000 };
  let progress = { view: null, partitions: null };
  // The partitions read finds the write at 30 s; the view read is still empty.
  progress = foldRead(progress, 'partitions', { held: true, completedAt: 30_000 }, bound);
  progress = foldRead(progress, 'view', { held: false, completedAt: 30_500 }, bound);
  assert.deepEqual(progress, { view: null, partitions: 30_000 });
  // Next poll: the view finds it at 33 s. A partitions request that only ends at
  // 63 s (or fails) changes nothing: that read is satisfied already.
  progress = foldRead(progress, 'view', { held: true, completedAt: 33_000 }, bound);
  progress = foldRead(progress, 'partitions', { held: false, completedAt: 63_000 }, bound);
  assert.deepEqual(progress, { view: 33_000, partitions: 30_000 });
  assert.equal(pairHeld(progress), true);
  // A read that completes after the bound does not count, even when it finds the write.
  const late = foldRead({ view: null, partitions: 30_000 }, 'view', { held: true, completedAt: 61_000 }, bound);
  assert.equal(pairHeld(late), false);
  assert.equal(foldRead({ view: null, partitions: null }, 'view', { held: true, completedAt: 61_000 }, { from: 2_000, boundMs: 60_000 }).view, 59_000);
});

// The verdicts of an observed subscription as the report prints them: each
// result through the known gaps, a quiet pass printing nothing. The graph is
// public unless the options say otherwise.
function subscriptionVerdicts(observation, options) {
  const results = subscriptionResults(observation, { private: false, member: true, ...options });
  const printed = result => {
    const { verdict, text } = classify(result);
    return verdict === 'quiet' ? { verdict: 'none', text: '' } : { verdict, text };
  };
  return { definition: printed(results.definition), synced: printed(results.synced) };
}

test('one poller observes the definition and the synced flag against their own deadlines', () => {
  const deadlines = { definitionMs: 90_000, syncedMs: 60_000 };
  const listing = (defined, synced) => ({ readable: true, defined, entry: { id: 'g', subscribed: true, synced, ...(defined ? { accessPolicy: 'public' } : {}) } });
  const fold = (steps) => steps.reduce((o, [age, listed]) => foldSubscription(o, listed, age, deadlines), freshSubscription());
  // Synced at 20 s, the definition at 75 s: both in time although the synced deadline came first.
  const both = fold([[2_000, listing(false, false)], [20_000, listing(false, true)], [62_000, listing(false, true)], [75_000, listing(true, true)]]);
  assert.equal(both.done, true);
  assert.deepEqual([both.syncedAt, both.definedAt], [20_000, 75_000]);
  assert.deepEqual(subscriptionVerdicts(both, { registered: false, ...deadlines }), {
    definition: { verdict: 'none', text: '' }, synced: { verdict: 'pass', text: 'lists it as synced 20 s after it subscribed' },
  });
  // Not done before the later deadline is settled.
  assert.equal(fold([[20_000, listing(false, true)], [62_000, listing(false, true)]]).done, false);
  // The registered graph, no definition and never synced: both fail, with the deadlines' listings as evidence.
  const missing = fold([[30_000, listing(false, false)], [60_000, listing(false, false)], [90_000, listing(false, false)]]);
  const missingVerdicts = subscriptionVerdicts(missing, { registered: true, ...deadlines });
  assert.equal(missingVerdicts.definition.verdict, 'fail');
  assert.match(missingVerdicts.definition.text, /^holds no definition 90 s after it subscribed: its listing has no access policy/);
  assert.deepEqual(missingVerdicts.synced, { verdict: 'fail', text: 'lists it as subscribed=true synced=false 60 s after it subscribed' });
  // The definition held but the graph never synced: the synced flag fails, the definition is a quiet precondition.
  const held = fold([[5_000, listing(true, false)], [60_000, listing(true, false)], [90_000, listing(true, false)]]);
  assert.deepEqual(subscriptionVerdicts(held, { registered: true, ...deadlines }), {
    definition: { verdict: 'none', text: '' },
    synced: { verdict: 'fail', text: 'lists it as subscribed=true synced=false 60 s after it subscribed' },
  });
  // A success seen only at the deadline is late.
  const late = fold([[61_000, listing(false, true)], [91_000, listing(true, true)]]);
  const lateVerdicts = subscriptionVerdicts(late, { registered: false, ...deadlines });
  assert.deepEqual([lateVerdicts.synced.verdict, lateVerdicts.definition.verdict], ['fail', 'fail']);
  assert.equal(lateVerdicts.synced.text, 'lists it as synced only 61 s after it subscribed');
  assert.equal(lateVerdicts.definition.text, 'holds the definition only 91 s after it subscribed');
  // An unreadable listing at a deadline is a failure, also on the registered graph: no evidence, no exemption.
  const unreadable = { readable: false, why: 'HTTP 503' };
  const blind = fold([[60_000, unreadable], [90_000, unreadable]]);
  assert.deepEqual(subscriptionVerdicts(blind, { registered: true, ...deadlines }), {
    definition: { verdict: 'fail', text: 'its listing could not be read 90 s after it subscribed (HTTP 503)' },
    synced: { verdict: 'fail', text: 'its listing could not be read 60 s after it subscribed (HTTP 503)' },
  });
});

test('the topology is judged from one reading of each node, with the diagnostics of each link and stranger', () => {
  const owner = { number: 7, label: 'node7 (owner)', peerId: 'peer-owner' };
  const member1 = { number: 8, label: 'node8 (member1)', peerId: 'peer-member1' };
  const member2 = { number: 9, label: 'node9 (member2)', peerId: 'peer-member2' };
  const links = [[member1, owner, 'relayed'], [member2, owner, 'relayed'], [member1, member2, 'none']];
  const known = new Set(['peer-owner', 'peer-member1', 'peer-member2', 'peer-core1', 'peer-core2']);
  const relayed = peerId => ({ peerId, transport: 'relayed' });
  const direct = peerId => ({ peerId, transport: 'direct' });
  const answers = {
    7: [relayed('peer-member1'), relayed('peer-member2'), direct('peer-core1')],
    8: [relayed('peer-owner'), direct('peer-core1')],
    9: [relayed('peer-owner'), direct('peer-core2')],
  };
  const observe = overrides => new Map(Object.entries({ ...answers, ...overrides }).map(([number, connections]) => [Number(number),
    connections === null ? connectionsObservation(503, { error: 'busy' }) : connectionsObservation(200, { connections })]));
  const assess = overrides => judgeTopology({ observations: observe(overrides), links, members: [member1, member2], known });
  const judge = overrides => assess(overrides).problems;
  const settling = overrides => assess(overrides).settling;
  assert.deepEqual(judge({}), []);
  // A direct link to the owner, a link between the members, a stranger.
  assert.deepEqual(judge({ 8: [relayed('peer-owner'), direct('peer-owner'), relayed('peer-member2'), direct('peer-elsewhere1')] }), [
    'node8 (member1) holds 1 direct connection(s) to node7 (owner)',
    'node8 (member1) holds 1 connection(s) to node9 (member2)',
    'node8 (member1) is connected to 1 peer(s) that are no node of this devnet (sewhere1): they could carry the graph',
  ]);
  // A node whose connections could not be read fails each link from it, and says nothing about strangers.
  assert.deepEqual(judge({ 9: null }), [
    'the connections of node9 (member2) could not be read',
    'the connections of node9 (member2) could not be read',
  ]);
  // A link that only one side lists may still be opening: another reading tells, unless anything else is wrong.
  const early = [relayed('peer-member1'), direct('peer-core1')];
  assert.deepEqual(judge({ 7: early }), ['node7 (owner) holds no connection to node9 (member2)']);
  assert.equal(settling({ 7: early }), true);
  assert.equal(settling({}), false, 'nothing is missing');
  // The member can be the side that lists it late.
  const memberEarly = { 9: [direct('peer-core2')] };
  assert.deepEqual(judge(memberEarly), ['node9 (member2) holds no connection to node7 (owner)']);
  assert.equal(settling(memberEarly), true);
  // Two links can be opening at the same time, here one that the owner lists late and one that a member does.
  const twoEarly = { 7: [relayed('peer-member2'), direct('peer-core1')], ...memberEarly };
  assert.deepEqual(judge(twoEarly), ['node7 (owner) holds no connection to node8 (member1)', 'node9 (member2) holds no connection to node7 (owner)']);
  assert.equal(settling(twoEarly), true);
  assert.equal(settling({ 7: early, 9: [direct('peer-core2')] }), false, 'neither side lists it');
  for (const unread of [{ 7: null }, { 7: early, 9: null }]) assert.equal(settling(unread), false, 'one side could not be read');
  assert.equal(settling({ 7: early, 9: [direct('peer-owner')] }), false, 'the other side reached it directly');
  assert.equal(settling({ 7: early, 8: [relayed('peer-owner'), relayed('peer-member2')] }), false, 'the members reach each other');
  assert.equal(settling({ 7: early, 8: [relayed('peer-owner'), direct('peer-elsewhere1')] }), false, 'a member knows a stranger');
  assert.deepEqual(connectionsObservation(200, { connections: 'none' }), { readable: false });
  assert.deepEqual(connectionsObservation(200, null), { readable: false });
});

test('a pair is held, missing (with what each read last saw) or not written, as an ordinary result', () => {
  const graph = { key: 'registered', registered: true, private: false };
  const record = { author: { label: 'node8 (member1)', member: true }, graph, sub: 's', value: 'member1 live sub-graph (9)' };
  const node = { label: 'node9 (member2)' };
  assert.equal(describe(record), '"member1 live sub-graph (9)" by node8 (member1) in registered/s');
  const held = pairResult({ record, node, progress: { view: 3_000, partitions: 4_400 }, last: {} }, { boundMs: 60_000 });
  assert.deepEqual(held, { check: 'held', outcome: 'pass', text: '"member1 live sub-graph (9)" by node8 (member1) in registered/s at node9 (member2): held 4 s after the share' });
  const missing = pairResult({
    record: { ...record, sub: null }, node, fromWhat: 'member subscribed',
    progress: { view: 2_000, partitions: null }, last: { view: { held: true }, partitions: { held: false, different: '"other"' } },
  }, { boundMs: 60_000 });
  assert.deepEqual(missing, {
    check: 'held', outcome: 'fail',
    text: '"member1 live sub-graph (9)" by node8 (member1) in registered root at node9 (member2): NOT in the cross-partition read (holds another value: "other") 60 s after the member subscribed (found in view after 2 s)',
  });
  // A share the node could not confirm in time, followed through its job: the pair says so, held or not.
  const followed = pairResult({ record: { ...record, admission: 'indeterminate' }, node, progress: { view: 3_000, partitions: 4_400 }, last: {} }, { boundMs: 60_000 });
  assert.equal(followed.text, '"member1 live sub-graph (9)" by node8 (member1) in registered/s at node9 (member2): held 4 s after the share; the node could not confirm the share in time, so its job was followed');
  const followedMissing = pairResult({ record: { ...record, admission: 'indeterminate' }, node, progress: { view: null, partitions: null }, last: {} }, { boundMs: 60_000 });
  assert.match(followedMissing.text, /: NOT in the shared-working-memory view nor in the cross-partition read 60 s after the share; the node could not confirm the share in time, so its job was followed$/);
  const refused = pairResult({ record: { ...record, error: 'the author refused the asset: HTTP 404', errorCode: 'CONTEXT_GRAPH_NOT_FOUND' }, node }, { boundMs: 60_000 });
  assert.deepEqual(refused, {
    check: 'write-refused', outcome: 'fail',
    text: '"member1 live sub-graph (9)" by node8 (member1) in registered/s at node9 (member2): not written, the author refused the asset: HTTP 404',
    evidence: { registered: true, private: false, member: true, errorCode: 'CONTEXT_GRAPH_NOT_FOUND' },
  });
});

test('a daemon\'s log says which of its workers left without being asked to stop', () => {
  const start = at => `[${at}] Starting DKG edge node "devnet-node-7" (v10, abc)...\n2026-10-30 18:39:44 connect x [DKGAgent] Starting DKG node\n`;
  const stop = at => `[${at}] Shutting down...\n[${at}] Stopped.\n`;
  // Every start stopped first, as a run with the suite's own restarts: the agent's own start line is not a worker's.
  assert.deepEqual(workersThatLeft(''), []);
  assert.deepEqual(workersThatLeft(start('T1') + stop('T2')), []);
  assert.deepEqual(workersThatLeft(start('T1') + stop('T2') + start('T3') + stop('T4')), []);
  // Started again with no stop between: its supervisor did that.
  assert.deepEqual(workersThatLeft(start('T1') + start('T2') + stop('T3')), [{ restartedAt: 'T2' }]);
  assert.deepEqual(workersThatLeft(start('T1') + start('T2') + start('T3') + stop('T4')), [{ restartedAt: 'T2' }, { restartedAt: 'T3' }]);
  // No stop after the last start: it left and nothing started it again.
  assert.deepEqual(workersThatLeft(start('T1') + stop('T2') + start('T3')), [{ restartedAt: null }]);
  assert.deepEqual(workersThatLeft(start('T1') + start('T2')), [{ restartedAt: 'T2' }, { restartedAt: null }]);
  // A core's start reads the same; a line that only mentions the words does not count.
  assert.deepEqual(workersThatLeft('[T1] Starting DKG core node "n" (v)...\n[T2] Starting DKG core node "n" (v)...\n[T3] Shutting down...\n'), [{ restartedAt: 'T2' }]);
  assert.deepEqual(workersThatLeft(`${start('T1')}[T2] Publisher: Shutting down... later\n`), [{ restartedAt: null }]);
});

test('a worker that ended other than cleanly is named with what its supervisor saw', () => {
  const end = fields => `${JSON.stringify({ at: 'T', event: 'worker-exit', worker: 5, ...fields })}\n`;
  assert.deepEqual(workerEnds(''), []);
  assert.deepEqual(workerEnds(end({ code: 0, signal: null })), []);
  assert.deepEqual(workerEnds(end({ code: null, signal: 'SIGKILL' })), ['worker 5 end at T with signal SIGKILL']);
  assert.deepEqual(workerEnds(end({ code: 3, signal: null })), ['worker 5 end at T with exit code 3']);
  // What the worker itself said is for the kept file, and half a line is what a dying process can leave.
  assert.deepEqual(workerEnds(`{"event":"exit","code":3}\n{"event":"uncaught"}\n${end({ code: 1, signal: null })}{"event":"worker-ex`), ['worker 5 end at T with exit code 1']);
});
