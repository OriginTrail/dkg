// SPDX-License-Identifier: Apache-2.0
/**
 * An asset of 20,000 triples. A node reads and sends at most 16,384 in one
 * answer, so this one takes several. The second half of it is one property of
 * one entity: an answer of 16,384 ends between two of its values.
 *
 * Nodes 1 and 2 keep their data in an Oxigraph server, 3 and 4 in Blazegraph.
 * They take the asset over from its publish; the nodes that fetch it afterwards
 * are Edges, 5 and 6. On a machine with four processors the publish takes 15 to
 * 22 s, the nodes that follow it show the asset 10 to 28 s later, and a node
 * that fetches it afterwards within 5 s. With small sorted pages it was 50 to
 * 86 s, up to minutes, and 33 s or more.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { queryNode, readNodeConfig, sleep, subscribeToGraph, type DevnetNode } from '../_bootstrap/harness';
import { literalText, runsOnBlazegraph, storeBackend } from '../_bootstrap/published-values';
import { RUN, api, createPrivateGraph, identify, joinGraph, publish, says, until, type Answer, type Asset, type Graph, type Person } from '../absent-member/away-devnet';

const MINUTE = 60_000;
const PUBLISHED_WITHIN = 60_000;
const SHOWN_WITHIN = 90_000;
const FETCHED_WITHIN = 25_000;

const HALF = 10_000;
const LIST = `urn:large-asset:${RUN}:list`;
const ITEM = 'urn:large-asset:item';
const TEXT = 'urn:large-asset:text';
const NUMBERS = Array.from({ length: HALF }, (_, i) => i);
const QUADS = [
  ...NUMBERS.map((i) => ({ subject: LIST, predicate: ITEM, object: `"${i}"^^<http://www.w3.org/2001/XMLSchema#integer>` })),
  ...NUMBERS.map((i) => ({ subject: `urn:large-asset:${RUN}:${i}`, predicate: TEXT, object: `"text ${i}"` })),
];

let nodes: Person[] = [];
const node = (num: number): Person => nodes[num - 1]!;
const began = Date.now();
const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const say = (text: string): void => console.log(`[large-asset] ${secs(Date.now() - began)}: ${text}`);

/** What this node lacks of the asset, or shows beyond it, by numbers. Empty when every number is the asset's. */
async function differences(on: DevnetNode, graph: Graph): Promise<string> {
  const ask = async (sparql: string): Promise<number> => {
    const [row] = await queryNode(on, sparql, { contextGraphId: graph.id, view: 'verifiable-memory' });
    return Number(literalText(row?.n));
  };
  const shown = {
    items: await ask(`SELECT (COUNT(?item) AS ?n) WHERE { <${LIST}> <${ITEM}> ?item }`),
    sum: await ask(`SELECT (SUM(?item) AS ?n) WHERE { <${LIST}> <${ITEM}> ?item }`),
    texts: await ask(`SELECT (COUNT(?text) AS ?n) WHERE { ?entity <${TEXT}> ?text }`),
    different: await ask(`SELECT (COUNT(DISTINCT ?text) AS ?n) WHERE { ?entity <${TEXT}> ?text }`),
  };
  const whole = { items: HALF, sum: (HALF * (HALF - 1)) / 2, texts: HALF, different: HALF };
  return Object.entries(whole).filter(([key, value]) => shown[key as keyof typeof shown] !== value)
    .map(([key, value]) => `${key} ${shown[key as keyof typeof shown]} of ${value}`).join(', ');
}

/** Every one of these nodes shows the whole asset within the limit, counted from `since`. */
async function everyoneShows(readers: DevnetNode[], graph: Graph, since: number, limitMs: number): Promise<void> {
  const late = await Promise.all(readers.map(async (on) => {
    let last = 'no answer';
    while (Date.now() - since < limitMs) {
      last = await differences(on, graph).catch((error: Error) => error.message.slice(0, 300));
      const after = Date.now() - since;
      if (last === '') {
        say(`node${on.num} (${storeBackend(on)}) shows all of it after ${secs(after)}`);
        return after < limitMs ? '' : `node${on.num} (${storeBackend(on)}): only after ${secs(after)}`;
      }
      await sleep(1_000);
    }
    return `node${on.num} (${storeBackend(on)}): ${last}`;
  }));
  expect(late.filter(Boolean), `not shown within ${secs(limitMs)}`).toEqual([]);
}

/** Shares the asset and publishes it. Resolves to when the publish was answered. */
async function publishLarge(author: Person, graph: Graph): Promise<number> {
  const asset: Asset = { graph, label: 'asset', name: `large-${graph.label}-${RUN}`, subject: LIST, value: '' };
  const send = async (what: string, route: string, body: object): Promise<void> => {
    let answer: Answer | undefined;
    await until(`node${author.num} ${what}`, 2 * MINUTE, async () => {
      answer = await api(author, 'POST', route, { contextGraphId: graph.id, ...body }, 2 * MINUTE);
      if (answer.status < 500 && answer.status !== 207 && answer.status !== 0 && answer.status >= 300) throw new Error(`node${author.num} ${what}: ${says(answer)}`);
      return answer.status >= 200 && answer.status < 300 && answer.status !== 207;
    }, () => says(answer), 2_000);
  };
  await send('writes the asset', '/api/knowledge-assets', { name: asset.name, quads: QUADS });
  await send('shares the asset', `/api/knowledge-assets/${encodeURIComponent(asset.name)}/swm/share`, {});
  const asked = Date.now();
  await publish(author, asset);
  const took = Date.now() - asked;
  say(`node${author.num} published ${QUADS.length} triples in ${graph.label} after ${secs(took)}`);
  // A slow publish is an error, but whether the nodes get every row is worth knowing all the same.
  expect.soft(took, 'the publish took').toBeLessThan(PUBLISHED_WITHIN);
  return Date.now();
}

async function follow(reader: Person, graph: Graph): Promise<void> {
  let last = '';
  await until(`node${reader.num} follows ${graph.label}`, MINUTE, async () => {
    const { status, json } = await subscribeToGraph(reader, graph.id);
    last = `HTTP ${status} ${JSON.stringify(json)}`;
    return status < 300;
  }, () => last);
}

beforeAll(async () => {
  nodes = await Promise.all([1, 2, 3, 4, 5, 6].map((num) => identify(readNodeConfig(num))));
  say(nodes.map((on) => `node${on.num} ${storeBackend(on)}`).join(', '));
  runsOnBlazegraph(node(3), 'an asset of 20,000 triples');
});

describe('an asset of 20,000 triples', () => {
  let open: Graph;

  it('is on every node soon after its publish, whatever the store', async () => {
    const author = node(6);
    const id = `${author.address}/large-open-${RUN}`;
    const made = await api(author, 'POST', '/api/context-graph/create', { id, name: 'large open', accessPolicy: 0, publishPolicy: 1, register: true }, 3 * MINUTE);
    expect(made.json, says(made)).toMatchObject({ registered: true });
    open = { id: made.json.created, label: 'open', curator: author };
    const readers = [1, 2, 3, 4].map(node);
    await Promise.all(readers.map((reader) => follow(reader, open)));
    await everyoneShows([author, ...readers], open, await publishLarge(author, open), SHOWN_WITHIN);
  });

  it('is on a node that follows the graph later', async () => {
    expect(open, 'published in the step before').toBeDefined();
    expect(await differences(node(5), open).catch(() => 'no answer'), 'before it follows the graph').not.toBe('');
    const since = Date.now();
    await follow(node(5), open);
    await everyoneShows([node(5)], open, since, FETCHED_WITHIN);
  });

  it('is on the node of a member who joins a private graph later', async () => {
    const [curator, member] = [node(5), node(6)];
    const graph = await createPrivateGraph(curator, 'large', [member]);
    await publishLarge(curator, graph);
    await joinGraph(member, graph);
    // How long joining takes is a matter of other suites.
    await everyoneShows([member], graph, Date.now(), FETCHED_WITHIN);
  });
});
