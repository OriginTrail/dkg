import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  Logger,
  MemoryLayer,
  TypedEventBus,
  buildAssertionSealQuads,
  buildCatalogAssertionScopeV1,
  createGraphKnowledgeAssetScope,
  encodeKAUpdateRequest,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  UpdateHandler,
  computeFlatKCRootV10,
  computePrivateRootV10,
  overlayLocallyTrustedKnowledgeAssetControls,
  replaceLocallyTrustedKnowledgeAssetControls,
  storeKnowledgeAssetWorkspaceHead,
  swmKaWriteLockKey,
} from '../src/index.js';

const CG = 'rootless-update';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const PUBLISHER = '0x2222222222222222222222222222222222222222';
const UAL = `did:dkg:otp:20430/${AUTHOR}/7`;
const KA_ID = (BigInt(AUTHOR) << 96n) | 7n;
const META = `did:dkg:context-graph:${CG}/_meta`;
const DKG = 'http://dkg.io/ontology/';
const PROV = 'http://www.w3.org/ns/prov#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

function nquads(quads: readonly Quad[], graph: string): Uint8Array {
  return new TextEncoder().encode(quads.map((quad) =>
    `<${quad.subject}> <${quad.predicate}> ${quad.object.startsWith('"') ? quad.object : `<${quad.object}>`} <${graph}> .`,
  ).join('\n'));
}

describe('UpdateHandler graph-scoped updates', () => {
  let store: OxigraphStore;
  let events: TypedEventBus;
  let chainRoot: Uint8Array;
  let chainRootCount: bigint;
  let chainAuthor: string | undefined;
  let versionAuthor: (version: bigint) => Promise<string>;
  let chainVerificationCount: number;
  let duringVerification: () => Promise<void>;
  let writeLocks: Map<string, Promise<void>>;
  let createHandler: () => UpdateHandler;
  let handler: UpdateHandler;
  const scope = createGraphKnowledgeAssetScope(UAL, '2');
  const vmGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope);
  const swmGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, scope);

  beforeEach(() => {
    store = new OxigraphStore();
    events = new TypedEventBus();
    chainRoot = new Uint8Array(32);
    chainRootCount = 2n;
    chainAuthor = undefined;
    versionAuthor = async () => { throw new Error('no answer'); };
    chainVerificationCount = 0;
    duringVerification = async () => {};
    writeLocks = new Map();
    const chain = {
      chainId: 'otp:20430',
      verifyKAUpdate: async () => {
        chainVerificationCount += 1;
        await duringVerification();
        return {
          verified: true,
          onChainMerkleRoot: chainRoot,
          blockNumber: 20,
          txIndex: 3,
          merkleRootCount: chainRootCount,
          authorAddress: chainAuthor,
        };
      },
      getKAContextGraphId: async () => 42n,
      getKnowledgeAssetVersionAuthor: (_kaId: bigint, version: bigint) => versionAuthor(version),
    } as unknown as ChainAdapter;
    createHandler = () => new UpdateHandler(store, chain, events, {
      knownBatchContextGraphs: new Map([[KA_ID.toString(), CG]]),
      resolveOnChainCgId: async (name) => name === CG ? '42' : null,
      writeLocks,
    });
    handler = createHandler();
  });

  /** What a share of `version` leaves on this node: its content, and its version in the head or in the catalog's seal. */
  async function receiveShare(version: string, title: string, place: 'head' | 'catalog'): Promise<void> {
    const quad = { subject: 'urn:asset:one', predicate: 'urn:p:value', object: `"${title}"`, graph: swmGraph };
    await store.dropGraph(swmGraph);
    await store.insert([quad]);
    if (place === 'head') {
      await storeKnowledgeAssetWorkspaceHead({
        store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: UAL, assertionVersion: version, shareOperationId: `op-${version}`,
      });
      return;
    }
    const lane = { contextGraphId: CG, subGraphName: null } as Parameters<typeof buildCatalogAssertionScopeV1>[0];
    const metaGraph = `did:dkg:context-graph:${buildCatalogAssertionScopeV1(lane)}/_meta`;
    await store.deleteByPattern({ graph: metaGraph, subject: 'urn:catalog:seal' }); // the catalog keeps one seal per asset
    await store.insert(buildAssertionSealQuads({
      assertionUri: 'urn:catalog:seal', metaGraph,
      merkleRoot: computeFlatKCRootV10([{ ...quad, graph: '' }], []), authorAddress: AUTHOR,
      authorAttestationR: new Uint8Array(32).fill(1), authorAttestationVS: new Uint8Array(32).fill(2), authorSchemeVersion: 1,
      chainId: 20430n, kav10Address: PUBLISHER, reservedKaId: KA_ID, finalizedAtIso: '2026-01-01T00:00:00.000Z',
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: UAL, assertionVersion: version, publicTripleCount: 1, privateTripleCount: 0,
    }));
  }
  async function valuesIn(graph: string): Promise<unknown[]> {
    const found = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { ?s <urn:p:value> ?o } }`);
    return found.type === 'bindings' ? found.bindings.map((row) => row['o']) : [];
  }
  const second: Quad = { subject: 'urn:asset:one', predicate: 'urn:p:value', object: '"second"', graph: '' };

  async function seedPriorMetadata(options: {
    accessPolicy?: 'public' | 'ownerOnly' | 'allowList';
    privateTripleCount?: number;
    subGraphName?: string;
  } = {}): Promise<void> {
    const accessPolicy = options.accessPolicy ?? 'allowList';
    await store.insert([
      { subject: UAL, predicate: `${DKG}contentScopeVersion`, object: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"^^<${XSD}integer>`, graph: META },
      { subject: UAL, predicate: `${DKG}assertionVersion`, object: `"1"^^<${XSD}integer>`, graph: META },
      { subject: UAL, predicate: `${DKG}accessPolicy`, object: `"${accessPolicy}"`, graph: META },
      ...(accessPolicy === 'allowList'
        ? [{ subject: UAL, predicate: `${DKG}allowedPeer`, object: '"peer-a"', graph: META }]
        : []),
      ...(options.privateTripleCount !== undefined
        ? [{ subject: UAL, predicate: `${DKG}privateTripleCount`, object: `"${options.privateTripleCount}"^^<${XSD}integer>`, graph: META }]
        : []),
      ...(options.subGraphName
        ? [{ subject: UAL, predicate: `${DKG}subGraphName`, object: `"${options.subGraphName}"`, graph: META }]
        : []),
      { subject: UAL, predicate: `${DKG}publisherPeerId`, object: '"original-peer"', graph: META },
      { subject: UAL, predicate: `${PROV}wasAttributedTo`, object: `did:dkg:agent:${AUTHOR}`, graph: META },
    ]);
  }

  function message(
    publicQuads: readonly Quad[],
    privateQuads: readonly Quad[] = [],
    overrides: Record<string, unknown> = {},
  ): Uint8Array {
    const privateMerkleRoot = computePrivateRootV10(privateQuads);
    chainRoot = computeFlatKCRootV10(
      publicQuads.map((quad) => ({ ...quad, graph: '' })),
      privateMerkleRoot ? [privateMerkleRoot] : [],
    );
    return encodeKAUpdateRequest({
      contextGraphId: CG,
      batchId: KA_ID,
      nquads: nquads(publicQuads, vmGraph),
      manifest: [],
      publisherPeerId: 'replay-peer',
      publisherAddress: PUBLISHER,
      txHash: `0x${'ab'.repeat(32)}`,
      blockNumber: 20,
      newMerkleRoot: chainRoot,
      timestampMs: Date.now(),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: UAL,
      assertionVersion: '2',
      publicTripleCount: publicQuads.length,
      ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
      privateTripleCount: privateQuads.length,
      ...overrides,
    });
  }

  it('removes the copy that an earlier release made of the replaced version', async () => {
    await seedPriorMetadata({ accessPolicy: 'public' });
    const scopedData = `did:dkg:context-graph:${CG}/context/42`;
    const old = { subject: 'urn:asset:one', predicate: 'urn:p:value', object: '"old"' };
    const merkleRoot = `"${Buffer.from(computeFlatKCRootV10([{ ...old, graph: '' }], [])).toString('hex')}"`;
    await store.insert([
      { ...old, graph: vmGraph }, { ...old, graph: scopedData },
      ...[META, `${scopedData}/_meta`].map(graph => ({ subject: UAL, predicate: `${DKG}merkleRoot`, object: merkleRoot, graph })),
      { subject: 'urn:asset:other', predicate: 'urn:p:value', object: '"kept"', graph: scopedData },
    ]);

    await handler.handle(message([{ ...old, object: '"new"', graph: vmGraph }]), 'forwarding-peer');

    const held = await store.query('SELECT ?g ?o WHERE { GRAPH ?g { ?s <urn:p:value> ?o } } ORDER BY ?o');
    expect(held.type === 'bindings' && held.bindings.map(row => [row['g'], row['o']]))
      .toEqual([[scopedData, '"kept"'], [vmGraph, '"new"']]);
    expect(await store.countQuads(`${scopedData}/_meta`)).toBe(0);
  });

  it.each([
    { label: 'no triples', overrides: { publicTripleCount: 0, privateTripleCount: 0 } },
    {
      label: 'an undeclared private root',
      overrides: {
        publicTripleCount: 1,
        privateTripleCount: 0,
        privateMerkleRoot: new Uint8Array(32),
      },
    },
  ])('rejects a graph-scoped update with $label before chain verification', async ({ overrides }) => {
    await seedPriorMetadata();

    await handler.handle(message([], [], overrides), 'forwarding-peer');

    expect(chainVerificationCount).toBe(0);
    expect(await store.countQuads(vmGraph)).toBe(0);
  });

  it('atomically replaces the exact VM graph and preserves KA access metadata', async () => {
    await seedPriorMetadata();
    await store.insert([
      { subject: 'urn:stale', predicate: 'urn:p:value', object: '"old"', graph: vmGraph },
      { subject: 'urn:new:a', predicate: 'urn:p:value', object: '"a"', graph: swmGraph },
    ]);
    const publicQuads: Quad[] = [
      { subject: 'urn:new:a', predicate: 'urn:p:value', object: '"a"', graph: '' },
      { subject: 'urn:other:b', predicate: 'urn:p:value', object: '"b"', graph: '' },
    ];
    const privateQuads: Quad[] = [
      { subject: 'urn:secret', predicate: 'urn:p:value', object: '"hidden"', graph: '' },
    ];

    await handler.handle(message(publicQuads, privateQuads), 'forwarding-peer');

    expect(await store.countQuads(vmGraph)).toBe(2);
    expect(await store.countQuads(swmGraph)).toBe(0);
    const state = await store.query(
      `ASK { GRAPH <${META}> {
        <${UAL}> <${DKG}assertionVersion> "2"^^<${XSD}integer> ;
          <${DKG}accessPolicy> "allowList" ;
          <${DKG}allowedPeer> "peer-a" ;
          <${DKG}publisherPeerId> "original-peer" ;
          <${PROV}wasAttributedTo> <did:dkg:agent:${AUTHOR}> ;
          <${DKG}status> "confirmed" .
      } }`,
    );
    expect(state).toMatchObject({ type: 'boolean', value: true });
    const legacyRoots = await store.query(
      `ASK { GRAPH <${META}> { <${UAL}> <${DKG}rootEntity> ?root } }`,
    );
    expect(legacyRoots).toMatchObject({ type: 'boolean', value: false });
  });

  const NEW_OWNER = '0x3333333333333333333333333333333333333333';
  const secret: Quad[] = [{ subject: 'urn:secret', predicate: 'urn:p:value', object: '"hidden"', graph: '' }];
  const former = { policy: ['"allowList"'], peer: ['"original-peer"'], allowed: ['"peer-a"'] };

  it.each([
    ['starts with the settings of a new owner, for a version with a private part', NEW_OWNER, secret, { policy: ['"ownerOnly"'], peer: ['"replay-peer"'], allowed: [] }],
    ['starts with the settings of a new owner, for a version without one', NEW_OWNER, [], { policy: ['"public"'], peer: ['"replay-peer"'], allowed: [] }],
    ['keeps the settings of the same owner', AUTHOR, secret, former],
    ['goes by the UAL when the record names no author, for a new owner', NEW_OWNER, secret, { policy: ['"ownerOnly"'], peer: ['"replay-peer"'], allowed: [] }],
    ['goes by the UAL when the record names no author, for the author in it', AUTHOR, secret, former],
  ])('%s', async (what, author, privateQuads, expected) => {
    await seedPriorMetadata();
    if (what.includes('no author')) await store.deleteByPattern({ graph: META, subject: UAL, predicate: `${PROV}wasAttributedTo` });
    chainAuthor = author;

    await handler.handle(message([{ subject: 'urn:new:a', predicate: 'urn:p:value', object: '"a"', graph: '' }], privateQuads), 'forwarding-peer');

    const record = await store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { <${UAL}> ?p ?o } }`);
    const objects = (predicate: string) => record.type === 'bindings'
      ? record.bindings.filter(row => row['p'] === predicate).map(row => row['o']) : [];
    expect(await store.countQuads(vmGraph)).toBe(1);
    expect(objects(`${PROV}wasAttributedTo`)).toEqual([`did:dkg:agent:${chainAuthor}`]);
    expect({
      policy: objects(`${DKG}accessPolicy`), peer: objects(`${DKG}publisherPeerId`), allowed: objects(`${DKG}allowedPeer`),
    }).toEqual(expected);
  });

  const anew = { policy: ['"public"'], peer: ['"replay-peer"'], allowed: [] };
  const ZERO = `0x${'00'.repeat(20)}`;
  const recordOf = async () => {
    const record = await store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { <${UAL}> ?p ?o } }`);
    const objects = (predicate: string) => record.type === 'bindings'
      ? record.bindings.filter(row => row['p'] === predicate).map(row => row['o']) : [];
    return {
      author: objects(`${PROV}wasAttributedTo`),
      settings: { policy: objects(`${DKG}accessPolicy`), peer: objects(`${DKG}publisherPeerId`), allowed: objects(`${DKG}allowedPeer`) },
    };
  };
  const third = [{ subject: 'urn:new:a', predicate: 'urn:p:value', object: '"a"', graph: '' }];
  afterEach(() => { Logger.setSink(null); });

  it.each([
    ['keeps the settings of a later owner', NEW_OWNER, NEW_OWNER, former, 0],
    ['starts anew for the first owner, who got the asset back', NEW_OWNER, AUTHOR, anew, 0],
    ['starts anew for a later owner when the chain does not answer', undefined, NEW_OWNER, anew, 1],
    ['starts anew for the first owner too when the chain does not answer', undefined, AUTHOR, anew, 1],
    ['starts anew when the chain names nobody', ZERO, AUTHOR, anew, 0],
  ])('%s, when the record of a second version lost its author', async (_what, secondAuthor, thirdAuthor, expected, warned) => {
    await seedPriorMetadata();
    await store.deleteByPattern({ graph: META, subject: UAL, predicate: `${PROV}wasAttributedTo` });
    await store.deleteByPattern({ graph: META, subject: UAL, predicate: `${DKG}assertionVersion` });
    await store.insert([{ subject: UAL, predicate: `${DKG}assertionVersion`, object: `"2"^^<${XSD}integer>`, graph: META }]);
    chainRootCount = 3n;
    chainAuthor = thirdAuthor;
    const asked: bigint[] = [];
    versionAuthor = async (version) => {
      asked.push(version);
      if (secondAuthor === undefined) throw new Error('no answer');
      return secondAuthor;
    };
    const warnings: string[] = [];
    Logger.setSink(({ level, message: line }) => { if (level === 'warn' && line.includes('default access settings')) warnings.push(line); });

    await handler.handle(message(third, [], { assertionVersion: '3' }), 'forwarding-peer');

    expect(asked).toEqual([2n]);
    expect(await recordOf()).toEqual({ author: [`did:dkg:agent:${thirdAuthor}`], settings: expected });
    expect(warnings).toHaveLength(warned);
    expect(warnings.every(line => line.includes(UAL))).toBe(true);
  });

  it('starts anew for a later owner when the replayed record has the settings of the first version', async () => {
    const root = (value: string) => `"${Buffer.from(computeFlatKCRootV10([{ ...third[0]!, object: value }], [])).toString('hex')}"`;
    const anchor = (version: string, merkleRoot: string): Quad[] => [
      { subject: UAL, predicate: `${DKG}assertionVersion`, object: `"${version}"^^<${XSD}integer>`, graph: META },
      { subject: UAL, predicate: `${DKG}merkleRoot`, object: merkleRoot, graph: META },
    ];
    await replaceLocallyTrustedKnowledgeAssetControls(store, UAL, [
      ...anchor('1', root('"first"')),
      { subject: UAL, predicate: `${DKG}accessPolicy`, object: '"allowList"', graph: META },
      { subject: UAL, predicate: `${DKG}allowedPeer`, object: '"peer-a"', graph: META },
      { subject: UAL, predicate: `${DKG}publisherPeerId`, object: '"original-peer"', graph: META },
    ]);
    await store.insert(await overlayLocallyTrustedKnowledgeAssetControls(store, META, UAL, [
      ...anchor('2', root('"second"')),
      { subject: UAL, predicate: `${DKG}contentScopeVersion`, object: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"^^<${XSD}integer>`, graph: META },
    ]));
    expect(await recordOf()).toEqual({ author: [], settings: former });
    chainRootCount = 3n;
    chainAuthor = NEW_OWNER;
    versionAuthor = async () => NEW_OWNER;

    await handler.handle(message(third, [], { assertionVersion: '3' }), 'forwarding-peer');

    expect(await recordOf()).toEqual({ author: [`did:dkg:agent:${NEW_OWNER}`], settings: anew });
  });

  it.each(['head', 'catalog'] as const)('keeps a newer share, named by its %s, that arrives while the update is checked', async (place) => {
    await seedPriorMetadata();
    await receiveShare('2', 'second', place);
    duringVerification = () => receiveShare('3', 'third', place);

    await handler.handle(message([second]), 'forwarding-peer');

    expect(await valuesIn(vmGraph)).toEqual(['"second"']);
    expect(await valuesIn(swmGraph)).toEqual(['"third"']);
  });

  it.each(['head', 'catalog'] as const)('drops the share of the version that the update stored, named by its %s', async (place) => {
    await seedPriorMetadata();
    await receiveShare('2', 'second', place);
    expect(await valuesIn(swmGraph)).toEqual(['"second"']);

    await handler.handle(message([second]), 'forwarding-peer');

    expect(await valuesIn(vmGraph)).toEqual(['"second"']);
    expect(await valuesIn(swmGraph)).toEqual([]);
  });

  it('drops the share of the published version when the catalog lists a newer one whose content is not here', async () => {
    await seedPriorMetadata();
    await receiveShare('3', 'third', 'catalog');
    await store.dropGraph(swmGraph);
    await store.insert([{ ...second, graph: swmGraph }]);

    await handler.handle(message([second]), 'forwarding-peer');

    expect(await valuesIn(vmGraph)).toEqual(['"second"']);
    expect(await valuesIn(swmGraph)).toEqual([]);
  });

  it('drops the share when the update comes again after the node stopped between storing it and dropping the share', async () => {
    await seedPriorMetadata();
    await receiveShare('2', 'second', 'head');
    const encoded = message([second]);
    const drop = vi.spyOn(store, 'dropGraph').mockRejectedValueOnce(new Error('the node stops'));
    await handler.handle(encoded, 'forwarding-peer');
    expect(drop).toHaveBeenCalledWith(swmGraph);
    expect(await valuesIn(vmGraph)).toEqual(['"second"']);
    expect(await valuesIn(swmGraph)).toEqual(['"second"']);

    // The next start remembers nothing of the first delivery.
    await createHandler().handle(encoded, 'forwarding-peer');
    expect(await valuesIn(vmGraph)).toEqual(['"second"']);
    expect(await valuesIn(swmGraph)).toEqual([]);
  });

  it('decides about the share only when no other write of the asset is running', async () => {
    await seedPriorMetadata();
    await receiveShare('2', 'second', 'head');
    const key = swmKaWriteLockKey(CG, undefined, UAL);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    writeLocks.set(key, held);

    const handled = handler.handle(message([second]), 'forwarding-peer');
    try {
      await vi.waitFor(() => expect(writeLocks.get(key)).not.toBe(held), { timeout: 5_000 });
      expect(await valuesIn(swmGraph)).toEqual(['"second"']);
      await receiveShare('3', 'third', 'head');
    } finally {
      release();
      await handled;
    }
    expect(await valuesIn(vmGraph)).toEqual(['"second"']);
    expect(await valuesIn(swmGraph)).toEqual(['"third"']);
  });

  it('declares exactly the graphs its materialization update writes', async () => {
    await seedPriorMetadata();
    const update = vi.spyOn(store, 'update');
    await handler.handle(message([{ subject: 'urn:new:a', predicate: 'urn:p:value', object: '"a"', graph: '' }]), 'forwarding-peer');
    const call = update.mock.calls.find(([, options]) => options?.source === 'publisher.updateHandler.graphScopedMaterialization');
    expect(call).toBeDefined();
    const [sparql, options] = call!;
    // The update reads no graph it does not write, so every graph it names is one it writes.
    const named = [...new Set([...sparql.matchAll(/GRAPH\s*<([^>]+)>/g)].map((match) => match[1]))].sort();
    expect(named).toEqual([vmGraph, META].sort());
    expect([...(options?.writtenGraphs ?? [])].sort()).toEqual(named);
  });

  it('materializes canonical Markdown section entities from a verified update', async () => {
    await seedPriorMetadata();
    const document = 'urn:document:construction-notes';
    const section = 'urn:dkg:ka-skolem:c14n0';
    const publicQuads: Quad[] = [
      {
        subject: document,
        predicate: 'http://dkg.io/ontology/hasSection',
        object: section,
        graph: '',
      },
      {
        subject: section,
        predicate: 'http://schema.org/name',
        object: '"Safety"',
        graph: '',
      },
    ];

    await handler.handle(message(publicQuads), 'forwarding-peer');

    const rows = await store.query(
      `SELECT ?section ?name WHERE { GRAPH <${vmGraph}> {
        <${document}> <http://dkg.io/ontology/hasSection> ?section .
        ?section <http://schema.org/name> ?name .
      } }`,
    );
    expect(rows).toMatchObject({
      type: 'bindings',
      bindings: [{ section, name: '"Safety"' }],
    });
  });

  it('supports a fully private update with no public placeholder triple', async () => {
    await seedPriorMetadata();
    await store.insert([{
      subject: 'urn:stale',
      predicate: 'urn:p:value',
      object: '"old"',
      graph: vmGraph,
    }]);
    const privateQuads: Quad[] = [{
      subject: 'urn:secret',
      predicate: 'urn:p:value',
      object: '"new"',
      graph: '',
    }];

    await handler.handle(message([], privateQuads), 'forwarding-peer');

    expect(await store.countQuads(vmGraph)).toBe(0);
    const state = await store.query(
      `ASK { GRAPH <${META}> {
        <${UAL}> <${DKG}publicTripleCount> "0"^^<${XSD}integer> ;
          <${DKG}privateTripleCount> "1"^^<${XSD}integer> ;
          <${DKG}status> "confirmed" .
      } }`,
    );
    expect(state).toMatchObject({ type: 'boolean', value: true });
  });

  it('preserves owner-only access without minting a public policy row', async () => {
    await seedPriorMetadata({ accessPolicy: 'ownerOnly' });
    const update: Quad[] = [{
      subject: 'urn:new', predicate: 'urn:p:value', object: '"new"', graph: '',
    }];

    await handler.handle(message(update), 'forwarding-peer');

    const policies = await store.query(
      `SELECT ?policy WHERE { GRAPH <${META}> { <${UAL}> <${DKG}accessPolicy> ?policy } }`,
    );
    expect(policies).toMatchObject({
      type: 'bindings',
      bindings: [{ policy: '"ownerOnly"' }],
    });
  });

  it.each([
    { label: 'gives the first private triples the default for private content', stored: 0, received: 1, expected: 'ownerOnly' },
    { label: 'does the same if the version before has no private count', stored: undefined, received: 1, expected: 'ownerOnly' },
    { label: 'keeps public if the version before had private triples', stored: 2, received: 1, expected: 'public' },
    { label: 'keeps public if the update has no private triples', stored: 0, received: 0, expected: 'public' },
  ])('$label', async ({ stored, received, expected }) => {
    await seedPriorMetadata({ accessPolicy: 'public', privateTripleCount: stored });
    const publicQuads: Quad[] = [{ subject: 'urn:new', predicate: 'urn:p:value', object: '"new"', graph: '' }];
    const privateQuads: Quad[] = [{ subject: 'urn:secret', predicate: 'urn:p:value', object: '"hidden"', graph: '' }];

    await handler.handle(message(publicQuads, privateQuads.slice(0, received)), 'forwarding-peer');

    const rows = await store.query(
      `SELECT ?version ?policy WHERE { GRAPH <${META}> {
        <${UAL}> <${DKG}assertionVersion> ?version ; <${DKG}accessPolicy> ?policy .
      } }`,
    );
    expect(rows).toMatchObject({
      type: 'bindings',
      bindings: [{ version: `"2"^^<${XSD}integer>`, policy: `"${expected}"` }],
    });
  });

  it('rejects either direction of root/sub-graph identity movement', async () => {
    const update: Quad[] = [{
      subject: 'urn:new', predicate: 'urn:p:value', object: '"new"', graph: '',
    }];
    await seedPriorMetadata();
    await store.insert([{
      subject: 'urn:stale', predicate: 'urn:p:value', object: '"root"', graph: vmGraph,
    }]);

    const nestedVmGraph = knowledgeAssetLayerGraphUri(
      CG,
      MemoryLayer.VerifiableMemory,
      scope,
      'nested',
    );
    await handler.handle(message(update, [], {
      subGraphName: 'nested',
      nquads: nquads(update, nestedVmGraph),
    }), 'forwarding-peer');
    expect(await store.countQuads(vmGraph)).toBe(1);

    store = new OxigraphStore();
    const subScopeGraph = knowledgeAssetLayerGraphUri(
      CG,
      MemoryLayer.VerifiableMemory,
      scope,
      'nested',
    );
    const chain = {
      chainId: 'otp:20430',
      verifyKAUpdate: async () => ({
        verified: true,
        onChainMerkleRoot: chainRoot,
        blockNumber: 20,
        txIndex: 3,
        merkleRootCount: 2n,
      }),
      getKAContextGraphId: async () => 42n,
    } as unknown as ChainAdapter;
    handler = new UpdateHandler(store, chain, events, {
      knownBatchContextGraphs: new Map([[KA_ID.toString(), CG]]),
      resolveOnChainCgId: async () => '42',
    });
    await seedPriorMetadata({ subGraphName: 'nested' });
    await store.insert([{
      subject: 'urn:stale', predicate: 'urn:p:value', object: '"sub"', graph: subScopeGraph,
    }]);

    await handler.handle(message(update), 'forwarding-peer');
    expect(await store.countQuads(subScopeGraph)).toBe(1);
  });

  it('fails closed when the receipt root differs from the wire payload root', async () => {
    await seedPriorMetadata();
    await store.insert([{
      subject: 'urn:stale', predicate: 'urn:p:value', object: '"old"', graph: vmGraph,
    }]);
    const update: Quad[] = [{
      subject: 'urn:new', predicate: 'urn:p:value', object: '"new"', graph: '',
    }];
    const encoded = message(update);
    chainRoot = new Uint8Array(32).fill(0xff);

    await handler.handle(encoded, 'forwarding-peer');

    expect(await store.countQuads(vmGraph)).toBe(1);
    const old = await store.query(`ASK { GRAPH <${vmGraph}> { <urn:stale> ?p ?o } }`);
    expect(old).toMatchObject({ type: 'boolean', value: true });
  });

  it('commits VM, metadata, and version atomically and replays after a failed transaction', async () => {
    await seedPriorMetadata();
    await store.insert([{
      subject: 'urn:stale', predicate: 'urn:p:value', object: '"old"', graph: vmGraph,
    }]);
    const update: Quad[] = [{
      subject: 'urn:new', predicate: 'urn:p:value', object: '"new"', graph: '',
    }];
    const encoded = message(update);
    const realUpdate = store.update.bind(store);
    let fail = true;
    store.update = async (...args) => {
      if (fail) {
        fail = false;
        throw new Error('injected atomic materialization failure');
      }
      return realUpdate(...args);
    };

    await handler.handle(encoded, 'forwarding-peer');
    expect(await store.countQuads(vmGraph)).toBe(1);
    expect(await store.query(
      `ASK { GRAPH <${META}> { <${UAL}> <${DKG}assertionVersion> "1"^^<${XSD}integer> } }`,
    )).toMatchObject({ type: 'boolean', value: true });

    await handler.handle(encoded, 'forwarding-peer');
    expect(await store.query(
      `ASK { GRAPH <${vmGraph}> { <urn:new> <urn:p:value> "new" } }`,
    )).toMatchObject({ type: 'boolean', value: true });
    expect(await store.query(
      `ASK { GRAPH <${META}> { <${UAL}> <${DKG}assertionVersion> "2"^^<${XSD}integer> } }`,
    )).toMatchObject({ type: 'boolean', value: true });
  });

  it('rejects non-canonical receiver RDF before materialization', async () => {
    await seedPriorMetadata();
    const update: Quad[] = [{
      subject: 'urn:new', predicate: 'urn:p:value', object: '"new"', graph: '',
    }];
    const wrongGraph = 'did:dkg:context-graph:attacker/_verifiable_memory';

    await handler.handle(message(update, [], {
      nquads: nquads(update, wrongGraph),
    }), 'forwarding-peer');

    expect(await store.countQuads(vmGraph)).toBe(0);
  });

  it('rejects mixed legacy roots and a chain-inconsistent assertion version', async () => {
    await seedPriorMetadata();
    await store.insert([{
      subject: 'urn:stale',
      predicate: 'urn:p:value',
      object: '"old"',
      graph: vmGraph,
    }]);
    const update: Quad[] = [{
      subject: 'urn:new',
      predicate: 'urn:p:value',
      object: '"new"',
      graph: '',
    }];

    await handler.handle(message(update, [], {
      manifest: [{ rootEntity: 'urn:legacy:root', privateTripleCount: 0 }],
    }), 'forwarding-peer');
    expect(await store.countQuads(vmGraph)).toBe(1);

    chainRootCount = 3n;
    await handler.handle(message(update), 'forwarding-peer');
    expect(await store.countQuads(vmGraph)).toBe(1);
  });

  it('defers an update until authoritative graph metadata has synced', async () => {
    const update: Quad[] = [{
      subject: 'urn:new',
      predicate: 'urn:p:value',
      object: '"new"',
      graph: '',
    }];

    await handler.handle(message(update), 'forwarding-peer');

    expect(await store.countQuads(vmGraph)).toBe(0);
  });

  it('rejects a UAL from a different chain namespace', async () => {
    await seedPriorMetadata();
    const update: Quad[] = [{
      subject: 'urn:new',
      predicate: 'urn:p:value',
      object: '"new"',
      graph: '',
    }];

    await handler.handle(message(update, [], {
      kaUal: `did:dkg:other:1/${AUTHOR}/7`,
    }), 'forwarding-peer');

    expect(await store.countQuads(vmGraph)).toBe(0);
  });
});
