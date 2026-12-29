// SPDX-License-Identifier: Apache-2.0
/**
 * Members of a private graph who were away, on real nodes and a real chain:
 * laptops are switched off most of the time, and nobody asks for anything
 * again when they come back. The curator is node 5, the member node 6, both
 * Edges; a seventh Edge, added for the run, is approved late and removed.
 *
 *   1. A member misses more than 64 shares, comes back and gets the next one
 *      within a minute and all of them within five; then it and the curator
 *      restart together and go on. Would have caught #4388 (a member refused
 *      every direct share after a gap of more than 64). #4228 (a restarted
 *      member did not dial its curator) only in part: here the two nodes also
 *      find each other through the Cores.
 *   2. A join approved while the new member is off reaches it after its start,
 *      by itself and through the redeliver route, and the curator's list of
 *      approvals still to deliver names it meanwhile. Would have caught #2832
 *      and #3109 (an approval whose metadata did not arrive stayed without
 *      effect until another restart).
 *   3. A member that was off while assets were published, and one updated
 *      twice, reads the last version of each and no other. Would have caught
 *      #3123 (an asset missed while a node was down still lacked minutes after
 *      its start) and #4425 (the old value next to the new one) on a receiver.
 *   4. A member and the curator restart, one after the other. From its first
 *      answer on, each node gives the right rows or says "try again". For a
 *      public graph, #4409 (a restarted node says that it has no shares)
 *      has a test in answers-on-every-store.
 *   5. A removed member gets nothing that the curator writes afterwards,
 *      shared or published, not even when its own node asks for what it
 *      missed, while the other member goes on. The curator's shares go out
 *      under a new key from then on.
 *
 * Every graph is the suite's own, one per test, so a test that fails leaves
 * the others to run. Preconditions and the run command: see vitest.config.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { detectDevnet } from '../_bootstrap/harness';
import { restart, watchThrough } from '../answers-on-every-store/nodes';
import {
  EVERY_WAY, PUBLISHED, SHARED,
  addTemporaryEdge, api, asking, askToJoin, createPrivateGraph, decide, directShares, identify, joinGraph, left, logSize,
  namesInStore, participants, publish, removeTemporaryEdges, restartTogether, say, says, share, start, stays, staysRead, stop, until,
  untilOpened, untilReads, untilRequested, update, watchApprovals,
  type Answer, type Asset, type Graph, type Person,
} from './away-devnet';
import { catchUpProblem, nodeKnowsItIsOut } from './catch-up-answer';

const MINUTE = 60_000;
/** So many missed messages of one key a node could skip before #4388. */
const OLD_GAP_LIMIT = 64;
const MISSED = 70;

let curator: Person;
let member: Person;

beforeAll(async () => {
  const found = await detectDevnet();
  if (!found) throw new Error('No devnet runs here. Start one: ./scripts/devnet.sh start 6');
  for (const num of [5, 6]) {
    const status = await api(found.nodes[num]!, 'GET', '/api/status');
    expect(status.json.nodeRole, `node${num} must run as an Edge: ${says(status)}`).toBe('edge');
  }
  curator = await identify(found.nodes[5]!);
  member = await identify(found.nodes[6]!);
});

// Whatever a test left behind, the next one and the next suite have both nodes.
const bothOn = async (): Promise<void> => {
  const turns: PromiseSettledResult<number>[] = [];
  for (const node of [curator, member]) if (node) turns.push(...await Promise.allSettled([start(node)]));
  expect(turns.flatMap((turn) => (turn.status === 'rejected' ? [String(turn.reason)] : [])), 'nodes that did not come back').toEqual([]);
};
beforeEach(bothOn);
afterAll(bothOn);

/** The keys of the direct shares that the node has sent into the graph since `from` in its log; waits for the first one. */
const keysOf = (node: Person, graph: Graph, from: number): Promise<string[]> =>
  until(`node${node.num} logs a direct share`, MINUTE, async () => {
    const keys = directShares(node, 'sent', graph, from).map((sent) => sent.epoch);
    return keys.length > 0 ? keys : undefined;
  });

describe('a member who was off', () => {
  it('gets the next share within a minute and more than 64 missed ones within five, and the next one after a restart of both within two', async () => {
    const graph = await createPrivateGraph(curator, 'gap', [member]);
    await joinGraph(member, graph);
    const first = await share(curator, graph, 'before');
    await untilReads(member, [first], [SHARED], 2 * MINUTE);
    // The member must hold the curator's key before it leaves: without it there is no gap in that key's messages.
    const key = await until('the curator logs its first direct share', MINUTE, async () => directShares(curator, 'sent', graph, 0)[0]);
    await untilOpened(member, graph, key, 0, 2 * MINUTE);

    await stop(member);
    const all: Asset[] = [first];
    for (let i = 1; i <= MISSED; i += 1) all.push(await share(curator, graph, `missed-${i}`));

    const memberLog = logSize(member);
    const back = await start(member);
    const curatorLog = logSize(curator);
    const next = await share(curator, graph, 'next');
    all.push(next);
    await untilReads(member, [next], [SHARED], left(back, MINUTE));

    // A catch-up may have brought it. It must open directly as well: a member that only catches up gets every later share late.
    const sent = await until('the curator logs the next direct share', MINUTE, async () => directShares(curator, 'sent', graph, curatorLog)[0]);
    expect(sent.epoch, 'not exercised: the curator took a new key while the member was off').toBe(key.epoch);
    expect(sent.index - key.index - 1, 'not exercised: messages of the key that the member missed').toBeGreaterThan(OLD_GAP_LIMIT);
    await untilOpened(member, graph, sent, memberLog, left(back, 3 * MINUTE));
    await untilReads(member, all, [SHARED], left(back, 5 * MINUTE));

    const again = await restartTogether([curator, member]);
    const last = await share(curator, graph, 'after-both-restarted');
    await untilReads(member, [last], [SHARED], left(again, 2 * MINUTE));
  });

  it('reads the last version of everything that was published and updated meanwhile, and no other', async () => {
    const graph = await createPrivateGraph(curator, 'versions', [member]);
    await joinGraph(member, graph);
    // The member holds the first version, so there is an old value that could stay.
    const changed = await publish(curator, await share(curator, graph, 'changed'));
    await untilReads(member, [changed], [PUBLISHED], 3 * MINUTE);

    await stop(member);
    const others = [
      await publish(curator, await share(curator, graph, 'new-1')),
      await publish(curator, await share(curator, graph, 'new-2')),
    ];
    await update(curator, changed, 'changed 2');
    const all = [await update(curator, changed, 'changed 3'), ...others];
    await untilReads(curator, all, EVERY_WAY, MINUTE);

    const back = await start(member);
    await untilReads(member, all, EVERY_WAY, left(back, 5 * MINUTE));
    // Versions that arrive late and in the wrong order must not win either.
    await staysRead(member, all, EVERY_WAY, 15_000);
  });

  it('has its rows from its first answer after a restart, or says "try again", and so does the curator', async () => {
    const graph = await createPrivateGraph(curator, 'restart', [member]);
    await joinGraph(member, graph);
    const published = await publish(curator, await share(curator, graph, 'published'));
    const shared = await share(curator, graph, 'shared');
    await untilReads(member, [shared], [SHARED], 4 * MINUTE);
    await untilReads(member, [published], EVERY_WAY, 4 * MINUTE);

    const both = EVERY_WAY.find(({ options }) => options.includeSharedMemory)!;
    const questions = [asking([shared], SHARED), asking([published], PUBLISHED), asking([published, shared], both)];
    for (const node of [member, curator]) {
      const watched = await watchThrough(node, questions, restart, 5 * MINUTE);
      const story = `node${node.num}:\n${watched.seen.join('\n')}`;
      say(story);
      expect(watched.wrong, story).toEqual([]);
      expect(watched.rightAfterMs, `the right rows never came for good. ${story}`).not.toBeNull();
    }
  });
});

describe('a member who joins late and one who is removed', () => {
  let other: Person;
  /** What the curator's list named during the first test, for the second one. */
  const listed: { whileOff?: string[]; afterwards?: string[] } = {};

  beforeAll(async () => { other = await addTemporaryEdge(); });
  beforeEach(async () => { await start(other); });
  afterAll(removeTemporaryEdges);

  it('gets an approval that was given while it was off, and reads the graph without asking again', async () => {
    const byItself = await createPrivateGraph(curator, 'by-itself', []);
    const redelivered = await createPrivateGraph(curator, 'redelivered', []);
    const graphs: Graph[] = [byItself, redelivered];
    const [first, second] = [await share(curator, byItself, 'before'), await share(curator, redelivered, 'before')];
    for (const graph of graphs) {
      expect(await askToJoin(other, graph), `somebody who isn't invited to ${graph.label} waits for an approval`).toBe('pending');
      await untilRequested(other, graph);
    }

    await stop(other);
    for (const graph of graphs) {
      const answer = await decide(graph, 'approve-join', other);
      expect(answer.json.status, `approve the request for ${graph.label}: ${says(answer)}`).toBe('approved');
    }
    // Read here and judged in the next test. The first try to deliver takes a moment to fail.
    listed.whileOff = await watchApprovals(other, graphs, 20_000, (names) => names.length === graphs.length);

    // From here on nobody asks for anything on the member's node.
    const back = await start(other);
    let answer: Answer | undefined;
    await until('the curator delivers the approval again', 90_000, async () => {
      answer = await decide(redelivered, 'redeliver-approval', other);
      return answer.status === 200 && answer.json.delivered === true && answer.json.peerId === other.peerId;
    }, () => says(answer), 5_000);
    await untilReads(other, [second], [SHARED], 2 * MINUTE);
    // The curator's node tries again after 5, 15, 30 and 60 s, each time at its next half minute.
    await untilReads(other, [first], [SHARED], left(back, 4 * MINUTE));
    const later = await share(curator, byItself, 'later');
    await untilReads(other, [first, later], [SHARED], 2 * MINUTE);
    listed.afterwards = await watchApprovals(other, graphs, 40_000, (names) => names.length === 0);
  });

  it('is on the curator\'s list of approvals still to deliver while it is off, and not afterwards', () => {
    expect(listed.whileOff, 'graphs with an approval still to deliver while the member was off').toEqual(['by-itself', 'redelivered']);
    expect(listed.afterwards, 'graphs with an approval still to deliver after the member read them').toEqual([]);
  });

  it('gets nothing that the curator writes after its removal, and the other member goes on', async () => {
    const graph = await createPrivateGraph(curator, 'removal', [member, other]);
    for (const person of [member, other]) await joinGraph(person, graph);
    const before = await share(curator, graph, 'before');
    for (const person of [member, other]) await untilReads(person, [before], [SHARED], 2 * MINUTE);
    // The same look that must find nothing later finds what was shared so far.
    expect(await namesInStore(other, [before]), 'what lies in the store before the removal').toEqual([before.name]);
    const keysBefore = await keysOf(curator, graph, 0);

    const answer = await decide(graph, 'remove-participant', other);
    expect(answer.json.ok, `remove the member: ${says(answer)}`).toBe(true);
    const members = await participants(curator, graph);
    expect(members, 'the member who stays').toContain(member.address.toLowerCase());
    expect(members, 'the removed member').not.toContain(other.address.toLowerCase());

    const removedAt = logSize(curator);
    const shared = await share(curator, graph, 'shared-after');
    expect((await keysOf(curator, graph, removedAt)).filter((key) => keysBefore.includes(key)), 'keys from before the removal that the curator still shares under').toEqual([]);
    const published = await publish(curator, await share(curator, graph, 'published-after'));
    await untilReads(member, [before, shared], [SHARED], 2 * MINUTE);
    await untilReads(member, [published], [PUBLISHED], 3 * MINUTE);

    // The writes are out. For half a minute more, while the removed member's node also asks for what it missed, its
    // store keeps what it had and gets nothing new.
    const look = async (): Promise<string> => {
      const names = await namesInStore(other, [before, shared, published]);
      return names.length === 1 && names[0] === before.name ? '' : `its store has [${names.join(', ')}] instead of [${before.name}]`;
    };
    // Until its node knows of the removal, it asks the curator and gets nothing. From then on it asks no member. A node
    // looks at the member list several times while it joins, so mostly it knows within seconds. Later it looks every five minutes.
    let caughtUp: Answer | undefined;
    const catchUp = until('the removed member\'s node asks no member any more', 6 * MINUTE, async () => {
      caughtUp = await api(other, 'POST', '/api/shared-memory/catchup', { contextGraphId: graph.id }, 2 * MINUTE);
      const problem = catchUpProblem(caughtUp, graph.id);
      if (problem) throw new Error(`the catch-up of the removed member: ${problem}: ${says(caughtUp)}`);
      return nodeKnowsItIsOut(caughtUp);
    }, () => says(caughtUp), 5_000);
    await Promise.all([stays('the removed member', 30_000, look), catchUp]);
    await stays('the removed member after its catch-up', 0, look);
  });
});
