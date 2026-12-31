// SPDX-License-Identifier: Apache-2.0
/**
 * Shares with é, č and an emoji between two kinds of store, on real nodes and
 * a real chain. Blazegraph gives such letters back as escapes and Oxigraph
 * gives the letters, so the same share has two texts. Node 3 runs on
 * Blazegraph, node 5 on Oxigraph. Each of them in turn owns a public and a
 * private graph and shares while the other one is off.
 *
 *   1. Back on, the other node gets the share with letters by catch-up, with
 *      its text, and so the plain one that was shared after it. Before this
 *      could work, a node on Oxigraph refused an emoji from Blazegraph, and
 *      the round of a private graph ended there.
 *   2. Further rounds find both and write neither again.
 *   3. A next version arrives, is published with the same root in the stores
 *      of both nodes, and its shared copies go, while the plain share stays.
 *
 * Every graph is the suite's own, and no wait is without an end: a share that
 * does not come is "not within N s", with what the node said last.
 * Preconditions and the run command: see vitest.config.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectDevnet } from '../_bootstrap/harness';
import { storeBackend } from '../_bootstrap/published-values';
import { PUBLISHED, SHARED, identify, left, logSize, say, share, start, stop, until, type Asset, type Graph, type Person } from '../absent-member/away-devnet';
import {
  askForShares, connect, graphOf, publishForRoot, shareNextVersion, storedRoots, untilTexts, writesOf, type Kind,
} from './letters-devnet';

const MINUTE = 60_000;
const LETTERS = 'kafić, čaj i café \u{1F389}';
const NEXT = 'još jedan čaj i café \u{1F680}';
const FURTHER_ROUNDS = 3;

const people = new Map<number, Person>();
const person = (num: number): Person => {
  const found = people.get(num);
  if (!found) throw new Error(`node${num} was not found at the start`);
  return found;
};

beforeAll(async () => {
  const found = await detectDevnet();
  if (!found) throw new Error('No devnet runs here. Start one: ./scripts/devnet.sh start 6');
  const [blazegraph, oxigraph] = [storeBackend(found.nodes[3]!), storeBackend(found.nodes[5]!)];
  if (blazegraph !== 'blazegraph' || oxigraph === 'blazegraph') {
    throw new Error(`NOT RUN: node3 has to be on Blazegraph and node5 on Oxigraph, but they are on ${blazegraph} and ${oxigraph} (is Docker up?)`);
  }
  for (const num of [3, 5]) people.set(num, await identify(found.nodes[num]!));
});

// Whatever a test left behind, the next one and the next suite have both nodes.
const bothOn = async (): Promise<void> => { for (const node of people.values()) await start(node); };
afterAll(bothOn);

describe.each<{ kind: Kind; from: number; to: number; stores: string }>([
  { kind: 'public', from: 3, to: 5, stores: 'Blazegraph to Oxigraph' },
  { kind: 'private', from: 3, to: 5, stores: 'Blazegraph to Oxigraph' },
  { kind: 'public', from: 5, to: 3, stores: 'Oxigraph to Blazegraph' },
  { kind: 'private', from: 5, to: 3, stores: 'Oxigraph to Blazegraph' },
])('shares in a $kind graph, $stores', ({ kind, from, to }) => {
  let author: Person;
  let reader: Person;
  let graph: Graph;
  let letters: Asset;
  let plain: Asset;
  let logAtStart = 0;
  let arrived = false;

  beforeAll(async () => {
    await bothOn();
    [author, reader] = [person(from), person(to)];
    graph = await graphOf(kind, author, reader);
    // The reader follows the graph for sure before it goes.
    await untilTexts(reader, [await share(author, graph, 'before')], SHARED, 3 * MINUTE);
    await stop(reader);
    letters = await share(author, graph, 'letters', LETTERS);
    plain = await share(author, graph, 'plain');
    await untilTexts(author, [letters, plain], SHARED, MINUTE);
    logAtStart = logSize(reader);
  });

  it('arrive by catch-up after a time away, with the same text, also the one after them', async () => {
    const back = await start(reader);
    await connect(reader, author);
    // A failure names each of the two that is missing.
    await untilTexts(reader, [letters, plain], SHARED, left(back, 3 * MINUTE), { meanwhile: () => askForShares(reader, graph, author) });
    arrived = true;
  });

  it('are not written again by further rounds', async () => {
    expect(arrived, 'not tried: the shares did not arrive').toBe(true);
    for (let round = 1; round <= FURTHER_ROUNDS; round += 1) {
      let problem = '';
      await until(`round ${round} of node${reader.num} with node${author.num}`, 3 * MINUTE, async () => {
        problem = await askForShares(reader, graph, author);
        return !problem;
      }, () => problem, 5_000);
    }
    const writes = writesOf(reader, graph, logAtStart);
    say(`node${reader.num}, ${graph.label}: of the 2 shares a catch-up wrote ${writes.size}, ${[...writes.values()].join(' and ') || 0} time(s)`);
    expect([...writes].filter(([, times]) => times > 1), 'shares that a catch-up wrote more than once').toEqual([]);
    await untilTexts(reader, [letters, plain], SHARED, 30_000);
  });

  it('get a next version and are published with one root, and then the shared copies go', async () => {
    await start(reader);
    const next = await shareNextVersion(author, letters, NEXT);
    await untilTexts(reader, [next], SHARED, 3 * MINUTE, { meanwhile: () => askForShares(reader, graph, author) });

    const { ual, root } = await publishForRoot(author, next);
    for (const node of [author, reader]) {
      await untilTexts(node, [next], PUBLISHED, 5 * MINUTE);
      let roots: string[] = [];
      await until(`the store of node${node.num} has the root ${root} of ${ual}, and no other`, MINUTE, async () => {
        roots = await storedRoots(node, ual);
        return roots.length === 1 && roots[0] === root;
      }, () => roots.join(', '));
      await untilTexts(node, [next], SHARED, 4 * MINUTE, { gone: true });
      // Only what was published leaves.
      if (arrived || node === author) await untilTexts(node, [plain], SHARED, 30_000);
    }
  });
});
