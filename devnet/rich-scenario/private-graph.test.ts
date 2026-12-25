/**
 * A private context graph on the devnet: who gets its data, through a publish and an update.
 *
 * node1 creates the graph and lets one other agent in, that of node5. After each step
 * node5 has the current value, node6 asks to join and is refused, and no store of
 * the nodes outside the graph holds a readable triple of it. The stores are asked
 * directly, below the nodes' own access check: an empty answer from a node would not
 * show whether it holds the data. The same question has to find the triple in the
 * stores of node1 and node5.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Wallet, hexlify } from 'ethers';
import { buildUpdateSeal } from '../../packages/publisher/test/_helpers/seal.js';
import {
  contractAt,
  detectDevnet,
  ensureAllIdentities,
  getJson,
  normTerm,
  postJson,
  queryNode,
  sleep,
  subscribeToGraph,
  type DevnetNode,
  type DevnetState,
} from '../_bootstrap/harness.js';

const NAME = 'http://schema.org/name';
const stamp = Date.now();
const graphId = `private-graph-${stamp}`;
const subject = `urn:devnet:private-graph:${stamp}`;
const content = (value: string) => [{ subject, predicate: NAME, object: value, graph: '' }];
const first = `"first value ${stamp}"`;
const second = `"second value ${stamp}"`;

let s: DevnetState;
let curator: DevnetNode;
let member: DevnetNode;
let outsiders: DevnetNode[];
let kaId = 0n;

/** The address of the agent a node acts as. */
async function agentOf(node: DevnetNode): Promise<string> {
  const { status, json } = await getJson(node, '/api/agents');
  const self = json?.agents?.find((agent: { connectionStatus?: string }) => agent.connectionStatus === 'self');
  expect(self?.agentAddress, `node${node.num} /api/agents ${status}`).toMatch(/^0x[0-9a-fA-F]{40}$/);
  return self.agentAddress;
}

/** Where the node's store answers queries; nothing for a store that runs inside the node. */
function storeEndpoint(node: DevnetNode): string | undefined {
  const { backend, options = {} } = JSON.parse(readFileSync(join(node.home, 'config.json'), 'utf8')).store;
  if (backend === 'oxigraph-server') return `http://127.0.0.1:${options.port ?? 7878}/query`;
  return backend === 'blazegraph' ? options.url : options.queryEndpoint;
}

/** How many triples of our subject the node's store holds, in any graph. */
async function storedTriples(node: DevnetNode): Promise<number> {
  const endpoint = storeEndpoint(node);
  if (!endpoint) throw new Error(`the store of node${node.num} cannot be asked directly`);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { Accept: 'application/sparql-results+json' },
    body: new URLSearchParams({
      query: `SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { <${subject}> ?p ?o } }`,
    }),
  });
  if (!res.ok) throw new Error(`node${node.num} store: ${res.status} ${await res.text()}`);
  return Number((await res.json()).results.bindings[0].n.value);
}

/**
 * `refused` once the node was told that it may not read the graph: on the request, or by the
 * catch-up that it started, provided that this brought nothing.
 */
async function answerToJoin(node: DevnetNode): Promise<string> {
  const { status, json } = await subscribeToGraph(node, graphId);
  if (status === 403 && /not authorized|invite/.test(json?.error ?? '')) return 'refused';
  const catchup = await getJson(node, `/api/sync/catchup-status?contextGraphId=${encodeURIComponent(graphId)}`);
  const { dataSynced, sharedMemorySynced } = catchup.json?.result ?? {};
  if (catchup.json?.status === 'denied' && dataSynced === 0 && sharedMemorySynced === 0) return 'refused';
  return `${status} ${JSON.stringify(json)}, catch-up ${JSON.stringify(catchup.json)}`;
}

async function expectJoinRefused(): Promise<void> {
  await expect.poll(() => answerToJoin(s.nodes[6]!), {
    timeout: 120_000, interval: 5_000, message: 'node6, not a member, may not join',
  }).toBe('refused');
}

/** The member has exactly `value`, node6 is still refused, and nobody outside the graph has anything. */
async function expectOnlyMembersHave(value: string): Promise<void> {
  await expect.poll(
    async () => (await queryNode(member, `SELECT ?o WHERE { <${subject}> <${NAME}> ?o }`, {
      contextGraphId: graphId,
      view: 'verifiable-memory',
    })).map((row) => normTerm(row.o)),
    { timeout: 180_000, interval: 3_000, message: `node${member.num}, a member, reads ${value}` },
  ).toEqual([value]);
  await expectJoinRefused();
  for (const node of [curator, member]) {
    expect(await storedTriples(node), `node${node.num}, in the graph, stores it`).toBeGreaterThan(0);
  }
  await expectNothingOutside();
}

async function expectNothingOutside(): Promise<void> {
  const held = await Promise.all(outsiders.map(async (node) => `node${node.num}: ${await storedTriples(node)}`));
  expect(held, 'triples in the stores of the nodes outside the graph').toEqual(outsiders.map((node) => `node${node.num}: 0`));
}

describe('private context graph', () => {
  beforeAll(async () => {
    const detected = await detectDevnet(6);
    if (!detected) {
      throw new Error('Devnet not running. Run: ./scripts/devnet.sh clean && ./scripts/devnet.sh start 6');
    }
    s = detected;
    await ensureAllIdentities(s, 4);
    curator = s.nodes[1]!;
    member = s.nodes[5]!;
    // Without Docker nodes 3 and 4 keep their store inside the node. Node 2, a Core as they
    // are, and node 6 can always be asked, so they stay in the list and fail if they can't.
    outsiders = [2, 3, 4, 6].map((num) => s.nodes[num]!)
      .filter((node) => [2, 6].includes(node.num) || storeEndpoint(node));
    console.log(`stores asked outside the graph: ${outsiders.map((node) => `node${node.num}`).join(', ')}`);

    const created = await postJson(curator, '/api/context-graph/create', {
      id: graphId,
      name: graphId,
      accessPolicy: 1,
      register: true,
      allowedAgents: [await agentOf(curator), await agentOf(member)],
    });
    expect(created.json?.registered, `create: ${created.status} ${JSON.stringify(created.json)}`).toBe(true);
  }, 240_000);

  it('a publish reaches the member; a node that is not a member is refused and stores nothing', async () => {
    await expect.poll(async () => (await subscribeToGraph(member, graphId)).status, {
      timeout: 120_000, interval: 5_000, message: `node${member.num}, a member, may join`,
    }).toBe(200);
    await expectJoinRefused();

    const shared = await postJson(curator, '/api/knowledge-assets', {
      contextGraphId: graphId, name: graphId, quads: content(first), finalize: true, alsoShareSwm: true,
    });
    expect(shared.json?.swmShared, `share: ${shared.status} ${JSON.stringify(shared.json)}`).toBe(true);
    const published = await postJson(curator, `/api/knowledge-assets/${graphId}/vm/publish`, {
      contextGraphId: graphId, options: { epochs: 1 },
    });
    expect(published.json?.status, `publish: ${published.status} ${JSON.stringify(published.json)}`).toBe('confirmed');
    kaId = BigInt(published.json.kaId);
    await expectOnlyMembersHave(first);
  }, 660_000);

  it('an update replaces the value for the member, and the others still have nothing', async () => {
    expect(kaId, 'the publish above gave an asset to update').toBeGreaterThan(0n);
    const owner: string = await contractAt(s, 'DKGKnowledgeAssets', [
      'function ownerOf(uint256) view returns (address)',
    ]).ownerOf(kaId);
    const wallet = curator.opWallets.find((w) => w.address.toLowerCase() === owner.toLowerCase());
    if (!wallet) throw new Error(`owner ${owner} of asset ${kaId} is not a wallet of node${curator.num}`);

    const seal = await buildUpdateSeal({
      kaId,
      quads: content(second),
      author: new Wallet(wallet.privateKey, s.provider),
      ctx: { provider: s.provider, kav10Address: await s.hub.getContractAddress('KnowledgeAssetsLifecycle') },
    });
    const updated = await postJson(curator, '/api/update', {
      kaId: String(kaId),
      contextGraphId: graphId,
      quads: content(second),
      precomputedUpdateAttestation: {
        expectedNewMerkleRoot: hexlify(seal.expectedNewMerkleRoot),
        authorAddress: seal.authorAddress,
        signature: { r: hexlify(seal.signature.r), vs: hexlify(seal.signature.vs) },
        schemeVersion: seal.schemeVersion,
      },
    });
    expect(updated.json?.status, `update: ${updated.status} ${JSON.stringify(updated.json)}`).toBe('confirmed');
    await expectOnlyMembersHave(second);
    // A node looks for assets it lacks once a minute: watch the stores for longer than that.
    const until = Date.now() + 75_000;
    while (Date.now() < until) {
      await sleep(5_000);
      await expectNothingOutside();
    }
  }, 600_000);
});
