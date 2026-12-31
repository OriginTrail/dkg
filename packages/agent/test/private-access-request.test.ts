import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DKGNode, MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { GraphManager, PrivateContentStore } from '@origintrail-official/dkg-storage';
import { computePrivateRootV10, generateGraphKnowledgeAssetMetadata, replaceLocallyTrustedKnowledgeAssetControls } from '@origintrail-official/dkg-publisher';
import { multiaddr } from '@multiformats/multiaddr';
import { ethers } from 'ethers';
import { DKGAgent } from '../src/dkg-agent.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';

const CG = 'manual-private-access';
const UAL = 'did:dkg:evm:31337/0x1111111111111111111111111111111111111111/0';
const agents: DKGAgent[] = [];
// Owned loopback bootstrap disables mDNS, so this test cannot discover other local agents.
const bootstrap = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false });
const payload = [{ subject: 'urn:secret', predicate: 'urn:value', object: '"private"', graph: '' }];

async function create(name: string, wallet = ethers.Wallet.createRandom()) {
  const agent = await DKGAgent.create({ name, listenHost: '127.0.0.1', listenPort: 0,
    bootstrapPeers: bootstrap.multiaddrs, chainAdapter: new MockChainAdapter('mock:31337', wallet.address),
    chainConfig: { operationalKeys: [wallet.privateKey] } as never, kaNumberAllocator: makeTestKaNumberAllocator(),
    rfc64CatalogActivation: { enabled: false },
    syncOnConnectEnabled: false, syncReconcilerEnabled: false, vmReconcilerEnabled: false,
  });
  agents.push(agent);
  await agent.start();
  return agent;
}

describe('manual private access over real local peers', () => {
  let publisher: DKGAgent;
  let allowed: DKGAgent;
  let denied: DKGAgent;

  async function publishAsset(ual: string, access: { accessPolicy: 'public' | 'allowList'; allowedPeers?: string[] }) {
    const manager = new GraphManager(publisher.store);
    await manager.ensureContextGraph(CG);
    const scope = createGraphKnowledgeAssetScope(ual, '1');
    await new PrivateContentStore(publisher.store, manager)
      .replaceKnowledgeAssetPrivateTriples(CG, scope, payload);
    const metadata = generateGraphKnowledgeAssetMetadata({
      ual, contextGraphId: CG, merkleRoot: new Uint8Array(32).fill(7),
      publisherPeerId: publisher.peerId, ...access,
      timestamp: new Date(0), assertionVersion: '1', publicTripleCount: 0, privateTripleCount: 1,
      privateMerkleRoot: computePrivateRootV10(payload)!,
      assertionGraph: knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope),
    }, { status: 'tentative' });
    await replaceLocallyTrustedKnowledgeAssetControls(publisher.store, ual, metadata);
    await publisher.store.insert(metadata);
  }

  /** Share a draft with one public and one private triple in a new public graph. */
  async function shareDraft(id: string, options: Parameters<DKGAgent['assertion']['promote']>[2]): Promise<string> {
    await publisher.createContextGraph({ id, name: id, accessPolicy: 0 });
    await publisher.registerContextGraph(id, { accessPolicy: 0 });
    await publisher.assertion.create(id, 'draft');
    await publisher.assertion.write(id, 'draft', {
      public: { '@id': 'urn:draft', 'http://schema.org/name': 'public part' },
      private: { '@id': 'urn:draft', 'http://schema.org/description': 'private part' },
    });
    const { kaUal } = await publisher.assertion.finalize(id, 'draft');
    await publisher.assertion.promote(id, 'draft', options);
    return kaUal!;
  }

  beforeAll(async () => {
    await bootstrap.start();
    publisher = await create('manual-access-publisher');
    allowed = await create('manual-access-allowed');
    denied = await create('manual-access-denied');
    await publishAsset(UAL, { accessPolicy: 'allowList', allowedPeers: [allowed.peerId] });
    await publisher.store.insert([{ subject: `did:dkg:context-graph:${CG}`,
      predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      object: 'https://dkg.network/ontology#ContextGraph', graph: `did:dkg:context-graph:${CG}/_meta`,
    }]);
    await allowed.node.libp2p.dial(multiaddr(publisher.multiaddrs[0]));
    await denied.node.libp2p.dial(multiaddr(publisher.multiaddrs[0]));
  }, 60_000);
  afterAll(async () => {
    for (const agent of agents.reverse()) await agent.stop();
    await bootstrap.stop();
  }, 30_000);

  it('lets the allowed peer explicitly fetch without claiming chain verification or inserting into its graph', async () => {
    const result = await allowed.requestPrivateAccess({ publisherPeerId: publisher.peerId, kaUal: UAL });
    expect(result).toMatchObject({ granted: true, storedInGraph: false,
      verification: { kind: 'peer-root-self-check', matches: true, chainAnchored: false },
      quads: payload,
    });
    const rows = await allowed.store.query(`SELECT ?s WHERE {
      { ?s <urn:value> "private" } UNION { GRAPH ?g { ?s <urn:value> "private" } }
    }`);
    expect(rows).toMatchObject({ type: 'bindings', bindings: [] });
    expect(allowed.getMessengerOutboxStats()).toMatchObject({ queuedEntries: 0 });
  });

  it('lists for the publisher the assets whose private part every peer can fetch', async () => {
    const page = { pageSize: 10 };
    expect(await publisher.listPrivateContentOpenToAll(page)).toEqual({ assets: [], unchecked: [] });

    const open = UAL.replace(/0$/, '1');
    await publishAsset(open, { accessPolicy: 'public' });

    expect(await denied.requestPrivateAccess({ publisherPeerId: publisher.peerId, kaUal: open })).toMatchObject({ granted: true });
    expect(await publisher.listPrivateContentOpenToAll(page)).toEqual({ unchecked: [], assets: [
      { ual: open, contextGraphId: CG, state: 'published', assertionVersion: '1', privateTripleCount: 1 },
    ] });
    expect(await denied.listPrivateContentOpenToAll(page)).toEqual({ assets: [], unchecked: [] });
  });

  it('preserves the physical-peer allow-list gate', async () => {
    const result = await denied.requestPrivateAccess({ publisherPeerId: publisher.peerId, kaUal: UAL });
    expect(result).toMatchObject({ granted: false, quads: [], storedInGraph: false });
    expect(result).not.toHaveProperty('privateMerkleRoot');
  });

  it.each([
    ['refuses', 'nobody named a policy', undefined, false],
    ['serves', 'the caller named "public"', 'public', true],
  ] as const)('%s the private part of a draft in a public graph when %s', async (_verb, _case, accessPolicy, granted) => {
    const kaUal = await shareDraft(`public-graph-${granted}`, accessPolicy ? { accessPolicy } : undefined);

    const result = await denied.requestPrivateAccess({ publisherPeerId: publisher.peerId, kaUal });

    expect(result.granted).toBe(granted);
    expect(result.quads.map((quad) => quad.object)).toEqual(granted ? ['"private part"'] : []);
  });

  it('serves the private part of a draft to a peer on its allow list, in a graph whose id has a slash', async () => {
    const id = `${publisher.getDefaultAgentAddress()}/project`;
    const kaUal = await shareDraft(id, { accessPolicy: 'allowList', allowedPeers: [allowed.peerId] });
    const ask = (peer: DKGAgent) => peer.requestPrivateAccess({ publisherPeerId: publisher.peerId, kaUal });

    expect(await ask(allowed)).toMatchObject({ granted: true, quads: [{ object: '"private part"' }] });
    expect(await ask(denied)).toMatchObject({ granted: false, quads: [] });
  });
});
