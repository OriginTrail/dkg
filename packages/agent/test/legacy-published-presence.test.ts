import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryLayer, contextGraphDataUri, contextGraphLayerUri, contextGraphMetaUri, contextGraphSubGraphUri } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateKCMetadata } from '@origintrail-official/dkg-publisher';
import { EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES, EXACT_GRAPH_EXPORT_MAX_ROWS, StoreResponseTooLargeError, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { TRUST_LEVEL_PREDICATE, LEGACY_TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE } from '@origintrail-official/dkg-core';
import { legacyPublishedPresence } from '../src/legacy-published-presence.js';
import { FinalizationHandler } from '../src/finalization-handler.js';
import {
  createLegacyAsset, asset, CG, ON_CHAIN_CG, AUTHOR, NUMBER, UAL, DKG, PUBLISHED, ROWS, EXTRA, classify,
} from './_helpers/legacy-asset.js';

type Fixture = ReturnType<typeof createLegacyAsset>;
let store: Fixture['store'];
let chain: Fixture['chain'];
let handler: Fixture['handler'];
let insert: Fixture['insert'];
let markPublished: Fixture['markPublished'];
let listMixedMembership: Fixture['listMixedMembership'];
let reconcile: Fixture['reconcile'];
beforeEach(() => { ({ store, chain, handler, insert, markPublished, listMixedMembership, reconcile } = createLegacyAsset()); });
afterEach(async () => {
  vi.restoreAllMocks();
  await store.close();
});

describe('legacy published presence', () => {
  async function expectMissing(target: FinalizationHandler, name?: string) {
    await expect(classify(target, name)).resolves.toEqual({ kind: 'none' });
    await expect(reconcile(target, name)).resolves.toBe('no-swm');
  }

  // A viable payload with only a local mismatch needs the chain read.
  // The chain-backed decision must still request recovery, never settle.
  async function expectChainMismatch(target: FinalizationHandler, name?: string) {
    await expect(classify(target, name)).resolves.toEqual({ kind: 'present' });
    await expect(reconcile(target, name)).resolves.toBe('no-swm');
  }

  async function expectLegacyCopy(target: FinalizationHandler, name?: string) {
    await expect(classify(target, name)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'legacy' });
    await expect(reconcile(target, name)).resolves.toBe('already-confirmed');
  }

  it('bounds a multi-root token lookup to its own collection amongst unrelated tokens', async () => {
    const meta = contextGraphMetaUri(CG);
    const data = contextGraphDataUri(CG);
    await markPublished();
    const collections = process.env.DKG_LEGACY_STRESS === '1' ? 3000 : 30;
    const sizes: number[] = [];
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      const result = await query(sparql, options);
      if (result.type === 'bindings' && options?.source?.startsWith('agent.finalization.legacy')) sizes.push(result.bindings.length);
      return result;
    });
    for (let first = 0; first < collections; first += first === 0 ? 1 : 30) {
      const rows: Quad[] = [];
      for (let i = first; i < Math.min(collections, first === 0 ? 1 : first + 30); i++) {
        const owner = i === 0 ? UAL : `urn:unrelated:${i}`;
        for (let j = 0; j < 20; j++) {
          const subject = `${owner}/${j}`;
          const root = `urn:root:${i}:${j}`;
          rows.push({ subject, predicate: DKG + 'partOf', object: owner, graph: meta },
            { subject, predicate: DKG + 'entity', object: root, graph: meta },
            { subject: root, predicate: 'urn:p', object: '"value"', graph: data });
        }
      }
      await store.insert(rows);
      if (!first) await expect(legacyPublishedPresence(store, asset)).resolves.toMatchObject({ status: 'present' });
    }
    const start = performance.now();
    await expect(legacyPublishedPresence(store, asset)).resolves.toMatchObject({ status: 'present' });
    expect(sizes).toHaveLength(4);
    expect(sizes.slice(2)).toEqual(sizes.slice(0, 2));
    if (collections === 3000) console.info('Legacy token lookup (ms)', performance.now() - start);
    await store.delete([{ subject: 'urn:root:0:19', predicate: 'urn:p', object: '"value"', graph: data }]);
    await expect(legacyPublishedPresence(store, asset)).resolves.toMatchObject({ status: 'missing' });
  }, 120_000);

  it('does not settle a public root after losing one of two predicates', async () => {
    const graph = contextGraphDataUri(CG);
    const row = ROWS[0]!;
    const description = { ...row, predicate: 'urn:description', graph };
    chain.root = computeFlatKCRootV10([row, description], []);
    await markPublished();
    await store.insert([{ subject: UAL, predicate: DKG + 'entity', object: row.subject, graph: contextGraphMetaUri(CG) }]);
    await insert(graph, [row, description]);
    await expect(reconcile(handler())).resolves.toBe('already-confirmed');
    await store.delete([description]);
    await expect(reconcile(handler())).resolves.toBe('no-swm');
  });

  it('settles all direct public roots with just one read of marker, namespace and payload', async () => {
    const graph = contextGraphMetaUri(CG);
    await store.insert(ROWS.map(row => ({ subject: UAL, predicate: DKG + 'entity', object: row.subject, graph })));
    await insert(contextGraphDataUri(CG), ROWS);
    await expectMissing(handler());
    await markPublished();
    const query = vi.spyOn(store, 'query');
    await expect(classify(handler())).resolves.toEqual({ kind: 'confirmed-vm', layout: 'legacy' });
    expect(query.mock.calls.map(([, opts]) => opts?.source)
      .filter(source => source?.startsWith('agent.finalization.legacy'))).toEqual(['agent.finalization.legacyRoute']);
    await expect(reconcile(handler())).resolves.toBe('already-confirmed');
  });

  it.each([UAL, 'urn:token'])('requires a real statement on the root identified by %s', async subject => {
    const graph = contextGraphMetaUri(CG);
    const root = ROWS[0]!.subject;
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      ...(subject === UAL ? [] : [{ subject, predicate: DKG + 'partOf', object: UAL, graph }]),
      { subject, predicate: DKG + 'rootEntity', object: root, graph },
      ...[TRUST_LEVEL_PREDICATE, LEGACY_TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE].map(predicate =>
        ({ subject: root, predicate, object: '"local"', graph: contextGraphDataUri(CG) })),
    ]);
    const target = handler();
    await expectMissing(target);
    await insert(contextGraphDataUri(CG), ROWS.slice(0, 1));
    chain.root = computeFlatKCRootV10([ROWS[0]!], []);
    await expectLegacyCopy(target);
  });

  it.each([UAL, 'urn:token'])('requires entity-only members and accepts dual links from %s', async subject => {
    const graph = contextGraphMetaUri(CG);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      ...(subject === UAL ? [] : [{ subject, predicate: DKG + 'partOf', object: UAL, graph }]),
      { subject, predicate: DKG + 'entity', object: ROWS[0]!.subject, graph },
      { subject, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      { subject, predicate: DKG + 'entity', object: ROWS[1]!.subject, graph },
    ]);
    const target = handler();
    await insert(contextGraphDataUri(CG), ROWS.slice(0, 1));
    await expectMissing(target);
    await insert(contextGraphDataUri(CG), ROWS.slice(1, 2));
    chain.root = computeFlatKCRootV10(ROWS.slice(0, 2), []);
    await expectLegacyCopy(target);
  });

  it('distinguishes disjoint subgraphs from ambiguous and shared owners of a public subject', async () => {
    const graph = contextGraphMetaUri(CG);
    const row = ROWS[0]!;
    const label = (subject: string, name: string) => ({ subject, predicate: DKG + 'subGraphName', object: `"${name}"`, graph });
    const other = UAL + '0';
    await store.insert([label(UAL, 'one'), label(other, 'two'), ...[UAL, other].flatMap(subject => [
      { subject, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject, predicate: DKG + 'entity', object: row.subject, graph },
    ])]);
    await insert(contextGraphSubGraphUri(CG, 'one'), [row]);
    await insert(contextGraphSubGraphUri(CG, 'two'), [EXTRA]);
    chain.root = computeFlatKCRootV10([ROWS[0]!], []);
    await expectLegacyCopy(handler(), 'one');
    await expectLegacyCopy(handler());
    const expectChainCheck = async () => {
      const target = handler();
      await expect(classify(target, 'one')).resolves.toEqual({ kind: 'present' });
      chain.root = computeFlatKCRootV10([row], []);
      await expect(reconcile(target, 'one')).resolves.toBe('already-confirmed');
      chain.root = computeFlatKCRootV10(ROWS, []);
      await expect(reconcile(target, 'one')).resolves.toBe('no-swm');
    };
    await store.insert([label(other, 'three')]);
    await expectChainCheck();
    await store.delete([label(other, 'two'), label(other, 'three')]);
    await expectChainCheck();
    await store.insert([label(other, 'one')]);
    await expectChainCheck();
  });

  it('ignores an entity-only duplicate of a complete token in the other metadata graph', async () => {
    const graph = contextGraphMetaUri(CG);
    const token = UAL + '/1';
    const row = ROWS[0]!;
    const link = { subject: token, predicate: DKG + 'entity', object: row.subject, graph };
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: token, predicate: DKG + 'partOf', object: UAL, graph },
      link,
      { ...link, graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) },
    ]);
    await insert(contextGraphDataUri(CG), [row]);
    chain.root = computeFlatKCRootV10([ROWS[0]!], []);
    await expectLegacyCopy(handler());
  });

  it.each([64, 65])('requires root verification when the ownership read fills (%i owners)', async count => {
    const graph = contextGraphMetaUri(CG);
    const links = (subject: string, name: string) => [
      { subject, predicate: DKG + 'entity', object: EXTRA.subject, graph },
      { subject, predicate: DKG + 'subGraphName', object: `"${name}"`, graph },
    ];
    chain.root = computeFlatKCRootV10([ROWS[0]!], []);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      ...links(UAL, 'one'),
      ...Array.from({ length: count }, (_, i) => links(`urn:other:${i}`, 'two')).flat(),
    ]);
    await insert(contextGraphSubGraphUri(CG, 'one'), [EXTRA]);
    if (count === 64) {
      await expect(classify(handler(), 'one')).resolves.toMatchObject({ kind: 'confirmed-vm' });
      await expect(reconcile(handler(), 'one')).resolves.toBe('no-swm');
    }
    else await expectChainMismatch(handler(), 'one');
  });

  it('rechecks the chain root when only a token carries the private commitment', async () => {
    const graph = contextGraphMetaUri(CG);
    const subject = UAL + '/1';
    const secret = new Uint8Array(32).fill(34);
    const row = ROWS[0]!;
    chain.root = computeFlatKCRootV10([row], [secret]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      { subject, predicate: DKG + 'partOf', object: UAL, graph },
      { subject, predicate: DKG + 'entity', object: row.subject, graph },
      { subject, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(secret)}"`, graph },
    ]);
    await insert(contextGraphDataUri(CG), [row]);
    await expectLegacyCopy(handler());
    chain.root = new Uint8Array(32).fill(7);
    await expect(reconcile(handler())).resolves.toBe('no-swm');
  });

  it('requires a named asset in its own subgraph even when other graphs contain every root', async () => {
    await listMixedMembership();
    await insert(contextGraphDataUri(CG), ROWS);
    await insert(contextGraphDataUri(CG, ON_CHAIN_CG.toString()), ROWS);
    await insert(contextGraphSubGraphUri(CG, 'other'), ROWS);
    const target = handler();
    const name = 'requested';
    await expectMissing(target, name);
    await insert(contextGraphSubGraphUri(CG, name), ROWS);
    await expectLegacyCopy(target, name);
  });

  it.each(['replica', 'author', 'checksummed author'])('resolves a partition-only legacy name for an unhinted %s', async layout => {
    const name = 'requested';
    await listMixedMembership();
    await store.insert([{ subject: UAL, predicate: DKG + 'subGraphName', object: '"requested"',
      graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) }]);
    await insert(contextGraphDataUri(CG), ROWS);
    await insert(PUBLISHED, ROWS);
    const target = handler();
    await expectMissing(target);
    const vm = contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, AUTHOR, NUMBER, name);
    const graph = layout === 'replica' ? contextGraphSubGraphUri(CG, name)
      : layout === 'author' ? vm : vm.replace(AUTHOR.toLowerCase(), AUTHOR);
    await insert(graph, ROWS);
    await expectLegacyCopy(target);
  });

  it.each([true, false])('requests recovery on every conflicting label pass (default payload=%s)', async hasPayload => {
    await listMixedMembership();
    if (hasPayload) await insert(contextGraphDataUri(CG), ROWS);
    await store.insert([
      { subject: UAL, predicate: DKG + 'subGraphName', object: '"one"', graph: contextGraphMetaUri(CG) },
      { subject: UAL, predicate: DKG + 'subGraphName', object: '"two"', graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) },
    ]);
    const target = handler();
    const insertSpy = vi.spyOn(store, 'insert');
    await expectMissing(target);
    await expectMissing(target);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it.each([true, false])('counts only token roots belonging to this UAL (own payload=%s)', async own => {
    const graph = contextGraphMetaUri(CG);
    await store.insert([UAL, UAL + '0'].flatMap((subject, i) => [
      { subject, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: subject + ':token', predicate: DKG + 'partOf', object: subject, graph },
      { subject: subject + ':token', predicate: DKG + 'rootEntity', object: ROWS[i]!.subject, graph },
    ]));
    await insert(contextGraphDataUri(CG), [ROWS[own ? 0 : 1]!]);
    chain.root = computeFlatKCRootV10([ROWS[0]!], []);
    if (own) await expectLegacyCopy(handler());
    else await expectMissing(handler());
  });

  it('permits a dangling duplicate only while a complete token pair survives', async () => {
    const graph = contextGraphMetaUri(CG);
    const entry = { subject: UAL + '/1', predicate: DKG + 'partOf', object: UAL, graph };
    const link = { ...entry, predicate: DKG + 'entity', object: ROWS[0]!.subject };
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      entry, link, { ...entry, graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) },
    ]);
    await insert(contextGraphDataUri(CG), ROWS);
    chain.root = computeFlatKCRootV10([ROWS[0]!], []);
    await expectLegacyCopy(handler());
    await store.delete([entry]); // The remaining link and partOf are in different graphs.
    await expectMissing(handler());
  });

  it.each(['token', 'both', 'collapsed'])('verifies a fully private member alongside a public member (%s)', async layout => {
    const graph = contextGraphMetaUri(CG, ON_CHAIN_CG.toString());
    const privateRoot = new Uint8Array(32).fill(17);
    const data = contextGraphDataUri(CG, ON_CHAIN_CG.toString());
    const child = { ...ROWS[0]!, subject: ROWS[0]!.subject + '/.well-known/genid/0', graph: data };
    const pub = { ...ROWS[0]!, object: child.subject, graph: data };
    const priv = { subject: UAL + '/2', predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot)}"`, graph };
    chain.root = computeFlatKCRootV10([pub, child], [privateRoot]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph: contextGraphMetaUri(CG) },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      pub, child, { ...child, subject: ROWS[0]!.subject + '0/.well-known/genid/0' },
      ...(layout === 'collapsed' ? [] : [
        { subject: UAL + '/1', predicate: DKG + 'partOf', object: UAL, graph },
        { subject: UAL + '/1', predicate: DKG + 'rootEntity', object: pub.subject, graph },
        { subject: UAL + '/2', predicate: DKG + 'partOf', object: UAL, graph },
        { subject: UAL + '/2', predicate: DKG + 'rootEntity', object: ROWS[1]!.subject, graph },
        priv,
      ]),
      ...(layout === 'token' ? [] : [
        { ...priv, subject: UAL },
        ...ROWS.slice(0, 2).map(row => ({ subject: UAL, predicate: DKG + 'entity', object: row.subject, graph })),
      ]),
    ]);
    const target = handler();
    await expectLegacyCopy(target);
    await store.insert([{ ...pub, predicate: TRUST_LEVEL_PREDICATE, object: '"local"' }]);
    await expectLegacyCopy(target);
    if (layout === 'both') {
      // A UAL-level copy must not hide damage to the token layout.
      await store.delete([priv]);
      await expectMissing(target);
      await store.insert([priv]);
      await expectLegacyCopy(target);
    }
    await store.delete([child]);
    // Every member now has some statement, but this asset lost a row.
    const unrelated = { ...ROWS[1]!, graph: contextGraphDataUri(CG) };
    await store.insert([unrelated]);
    await expectChainMismatch(target);
    await store.delete([unrelated]);
    await expectChainMismatch(target);
    const stale = { ...child, object: '"stale"' };
    await store.insert([stale]);
    await expectChainMismatch(target);
    await store.delete([stale]);
    await store.insert([child]);
    await expectLegacyCopy(target);
    await store.delete([pub]);
    await expectMissing(target);
    if (layout === 'collapsed') {
      await store.insert([pub]);
      // A single unpaired commitment cannot explain two absent subjects.
      await store.insert([{ subject: UAL, predicate: DKG + 'entity', object: ROWS[2]!.subject, graph }]);
      await expectMissing(target);
    }
  });

  it.each(['nested', 'detached', 'long'])('can still verify a %s legacy descendant', async layout => {
    const graph = contextGraphMetaUri(CG);
    const root = ROWS[0]!.subject;
    const prefix = root + '/.well-known/genid/';
    const linked = prefix + (layout === 'long' ? 'x'.repeat(16_385) : 'a');
    const rows = [
      { ...ROWS[0]!, object: layout === 'detached' ? '"value"' : linked },
      { ...ROWS[0]!, subject: linked, object: prefix + 'b' },
      ...(layout === 'nested' ? [{ ...ROWS[0]!, subject: prefix + 'b' }] : []),
    ];
    const secret = new Uint8Array(32).fill(23);
    chain.root = computeFlatKCRootV10(rows, [secret]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: root, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(secret)}"`, graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
    ]);
    await insert(contextGraphDataUri(CG), rows);
    const reads = vi.spyOn(store, 'query');
    await expectLegacyCopy(handler());
    const snapshots = reads.mock.calls.filter(([, opts]) => opts?.source === 'agent.finalization.legacyPrivateMembers');
    expect(snapshots.some(([text]) => text.includes('CONTAINS(STR(?root)'))).toBe(layout !== 'nested');
    if (layout === 'nested') {
      expect(snapshots.some(([text]) => text.includes(`<${prefix}a> <${prefix}b>`))).toBe(true);
    }
  });

  it('retains a full page of public data beside private metadata and detects a lost row', async () => {
    const graph = contextGraphMetaUri(CG);
    const privateRoot = new Uint8Array(32).fill(29);
    const data = contextGraphDataUri(CG);
    const rows = Array.from({ length: EXACT_GRAPH_EXPORT_MAX_ROWS }, (_, i) =>
      ({ ...ROWS[0]!, graph: data, object: `"v${i}"` }));
    chain.root = computeFlatKCRootV10(rows, [privateRoot]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      { subject: UAL + '/2', predicate: DKG + 'partOf', object: UAL, graph },
      { subject: UAL + '/2', predicate: DKG + 'rootEntity', object: ROWS[1]!.subject, graph },
      { subject: UAL + '/2', predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot)}"`, graph },
      ...rows,
    ]);
    const target = handler();
    await expect(reconcile(target)).resolves.toBe('already-confirmed');
    await store.delete([rows[0]!]);
    await expect(reconcile(target)).resolves.toBe('no-swm');
  }, 30_000);

  it.each([1, 2])('requires every token association for %i private members with one commitment', async count => {
    const graph = contextGraphMetaUri(CG);
    const root = new Uint8Array(32).fill(12);
    chain.root = computeFlatKCRootV10([], [root]);
    const commitment = (subject: string) => ({
      subject, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(root)}"`, graph,
    });
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      commitment(UAL),
      ...ROWS.slice(0, count).flatMap(({ subject: member }, i) => {
        const subject = UAL + '/' + (i + 1);
        return [
          { subject, predicate: DKG + 'partOf', object: UAL, graph },
          { subject, predicate: DKG + 'rootEntity', object: member, graph },
          commitment(subject),
        ];
      }),
    ]);
    const target = handler();
    await expectLegacyCopy(target);
    for (let i = 1; i <= count; i++) {
      const link = commitment(UAL + '/' + i);
      await store.delete([link]);
      await expectMissing(target);
      await store.insert([link]);
      await expectLegacyCopy(target);
    }
  });

  it('accepts a complete per-asset copy beside unrelated rows, and a split collection', async () => {
    const graph = contextGraphMetaUri(CG);
    const secret = new Uint8Array(32).fill(31);
    const root = ROWS[0]!;
    const more = { ...root, predicate: 'urn:other' };
    chain.root = computeFlatKCRootV10([root, more], [secret]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: root.subject, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(secret)}"`, graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
    ]);
    await insert(PUBLISHED, [root]);
    await insert(contextGraphDataUri(CG), [more]);
    const target = handler();
    await expectLegacyCopy(target);
    await insert(contextGraphDataUri(CG), [EXTRA]);
    await expectChainMismatch(target);
    await insert(PUBLISHED, [more]);
    await expectLegacyCopy(target);
  });

  it('stops after the root snapshot when public rows remain but the required commitment is gone', async () => {
    const graph = contextGraphMetaUri(CG);
    const root = ROWS[0]!;
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: root.subject, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
    ]);
    const query = store.query.bind(store);
    const snapshots: string[] = [];
    vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
      if (opts?.source !== 'agent.finalization.legacyPrivateMembers') return query(sparql, opts);
      snapshots.push(sparql);
      return { type: 'bindings', bindings: [
        { kind: 'member', copy: PUBLISHED, root: root.subject, p: root.predicate, o: root.object },
      ] };
    });
    expect(await legacyPublishedPresence(store, { ...asset, merkleRoot: chain.root })).toMatchObject({ status: 'missing' });
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).not.toContain('CONTAINS(STR(?root)');
  });

  it.each([0, 1])('enforces the byte bound on ordinary private bindings (+%i)', async extra => {
    const graph = contextGraphMetaUri(CG);
    const secret = new Uint8Array(32).fill(39);
    const priv = `"${ethers.hexlify(secret)}"`;
    const root = ROWS[0]!;
    const width = EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES + extra
      - Buffer.byteLength(PUBLISHED + root.subject + root.predicate + priv + priv + '""membercommitmentanchor');
    const object = `"é${'x'.repeat(width - Buffer.byteLength('é'))}"`;
    chain.root = computeFlatKCRootV10([{ ...root, object }], [secret]);
    const stored = `"${ethers.hexlify(chain.root)}"`;
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: root.subject, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: priv, graph },
    ]);
    const query = store.query.bind(store);
    const bindings: Record<string, string>[] = [{ kind: 'member', copy: PUBLISHED, root: root.subject, p: root.predicate, o: object }, { kind: 'commitment', hash: priv }, { kind: 'anchor', hash: stored }];
    vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) =>
      opts?.source === 'agent.finalization.legacyPrivateMembers' ? { type: 'bindings', bindings } : query(sparql, opts));
    await (extra ? expectMissing : expectLegacyCopy)(handler());
    if (extra === 0) {
      delete bindings[0]!.copy;
      expect(await legacyPublishedPresence(store, { ...asset, merkleRoot: chain.root })).toMatchObject({ status: 'unknown' });
    }
  });

  it('rejects only the extra row of an otherwise verifiable private snapshot', async () => {
    const graph = contextGraphMetaUri(CG);
    const privateRoot = new Uint8Array(32).fill(11);
    const priv = `"${ethers.hexlify(privateRoot)}"`;
    const capacity = 3 * EXACT_GRAPH_EXPORT_MAX_ROWS;
    const rows = Array.from({ length: capacity - 4 }, (_, i) =>
      ({ ...ROWS[0]!, object: `"v${i}"` }));
    chain.root = computeFlatKCRootV10(rows, [privateRoot]);
    const paired = ROWS[1]!.subject;
    const stored = `"${ethers.hexlify(chain.root)}"`;
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: paired, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: priv, graph },
    ]);
    const bindings: Record<string, string>[] = [
      ...rows.map(q => ({ kind: 'member', copy: PUBLISHED, root: q.subject, p: q.predicate, o: q.object })),
      { kind: 'member', root: paired }, { kind: 'commitment', paired, hash: priv }, { kind: 'anchor', hash: stored }, { kind: 'token' },
    ];
    const query = store.query.bind(store);
    let responseTooLarge = false;
    const limits: number[] = [];
    const bytes: Array<number | undefined> = [];
    vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
      if (opts?.source !== 'agent.finalization.legacyPrivateMembers') return query(sparql, opts);
      bytes.push(opts.maxResponseBytes);
      limits.push(Number(/LIMIT (\d+)\s*$/.exec(sparql)?.[1]));
      if (responseTooLarge) throw new StoreResponseTooLargeError(1024, 1025);
      return { type: 'bindings', bindings };
    });
    const target = handler();
    expect(bindings).toHaveLength(capacity);
    await expectLegacyCopy(target);
    // A UAL-level copy of the token commitment contributes no new data.
    bindings.push({ kind: 'commitment', hash: priv });
    await expectMissing(target);
    bindings.pop();
    responseTooLarge = true;
    await expectMissing(target);
    expect(limits).toEqual(Array(6).fill(capacity + 1));
    expect(bytes).toEqual(Array(6).fill(EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES));
  }, 60_000);

  it.each(['conflicting', 'malformed'])('defers %s local anchors to the supplied chain root', async kind => {
    const graph = contextGraphMetaUri(CG);
    const privateRoot = new Uint8Array(32).fill(31);
    chain.root = computeFlatKCRootV10([], [privateRoot]);
    const other = computeFlatKCRootV10([ROWS[0]!], [privateRoot]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot)}"`, graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: kind === 'malformed' ? '"bad"' : `"${ethers.hexlify(other)}"`, graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`,
        graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) },
    ]);
    const target = handler();
    await expect(classify(target)).resolves.toEqual({ kind: 'present' });
    await expect(reconcile(target)).resolves.toBe('already-confirmed');
    chain.root = other;
    await expect(reconcile(target)).resolves.toBe('no-swm');
  });

  it('accepts a collapsed private-only asset only when its entire commitment verifies', async () => {
    const graph = contextGraphMetaUri(CG);
    const privateRoot = new Uint8Array(32).fill(29);
    chain.root = computeFlatKCRootV10([], [privateRoot]);
    const commitment = (root: Uint8Array) => ({
      subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(root).slice(2)}"`, graph,
    });
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot).slice(2)}"`, graph },
      commitment(chain.root),
    ]);
    const target = handler();
    const read = vi.spyOn(store, 'query');
    await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'legacy' });
    expect(read.mock.calls.map(([, opts]) => opts?.source)
      .filter(source => source?.startsWith('agent.finalization.legacy')))
      .toEqual(['agent.finalization.legacyRoute', 'agent.finalization.legacyPrivateMembers']);
    await expect(reconcile(target)).resolves.toBe('already-confirmed');
    const previous = chain.root;
    chain.root = computeFlatKCRootV10([ROWS[0]!], [privateRoot]);
    await expect(reconcile(target)).resolves.toBe('no-swm');
    await store.delete([commitment(previous)]);
    await store.insert([commitment(chain.root)]);
    await expectChainMismatch(target);
  });

  it.each(['direct', 'token'])('checks the anchor when public subjects overlap (%s)', async layout => {
    const graph = contextGraphMetaUri(CG);
    const other = UAL + '0';
    const root = ROWS[0]!;
    chain.root = computeFlatKCRootV10([root], []);
    const intact = computeFlatKCRootV10([EXTRA], []);
    await store.insert([
      ...[UAL, other].map(subject => ({ subject, predicate: DKG + 'status', object: '"confirmed"', graph })),
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      { subject: other, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(intact)}"`, graph },
      { subject: other, predicate: DKG + 'entity', object: root.subject, graph },
      { subject: layout === 'token' ? UAL + '/1' : UAL, predicate: DKG + 'rootEntity', object: root.subject, graph },
      ...(layout === 'token' ? [{ subject: UAL + '/1', predicate: DKG + 'partOf', object: UAL, graph }] : []),
    ]);
    const data = contextGraphDataUri(CG);
    await insert(data, [root]);
    await expectLegacyCopy(handler());
    await insert(data, [EXTRA]);
    await expectLegacyCopy(handler());
    expect(await legacyPublishedPresence(store, { ...asset, ual: other, merkleRoot: intact })).toMatchObject({ status: 'present' });
    await store.delete([{ ...root, graph: data }]);
    await expectChainMismatch(handler());
    expect(await legacyPublishedPresence(store, { ...asset, ual: other, merkleRoot: intact })).toMatchObject({ status: 'present' });
  });

  it.each([0, 1])('isolates an overlapping publication and recovers after losing row %i', async index => {
    const graph = contextGraphMetaUri(CG);
    const data = contextGraphDataUri(CG);
    const rows = [ROWS[0]!, { ...ROWS[0]!, predicate: 'urn:description' }];
    chain.root = computeFlatKCRootV10(rows, []);
    const other = UAL + '0';
    const neighbor = computeFlatKCRootV10([EXTRA], []);
    await store.insert([UAL, other].flatMap(subject => [
      { subject, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject, predicate: DKG + 'entity', object: EXTRA.subject, graph },
      { subject, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(subject === UAL ? chain.root : neighbor)}"`, graph },
    ]));
    await insert(data, [...rows, EXTRA]);
    await expectLegacyCopy(handler());
    await store.delete([{ ...rows[index]!, graph: data }]);
    await expectChainMismatch(handler());
  });

  it('isolates a public neighbor while retaining the target private commitment', async () => {
    const graph = contextGraphMetaUri(CG);
    const data = contextGraphDataUri(CG);
    const row = ROWS[0]!;
    const secret = new Uint8Array(32).fill(43);
    chain.root = computeFlatKCRootV10([row], [secret]);
    const neighbor = computeFlatKCRootV10([EXTRA], []);
    const commitment = { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(secret)}"`, graph };
    await store.insert([commitment, ...[UAL, UAL + '0'].flatMap(subject => [
      { subject, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject, predicate: DKG + 'entity', object: row.subject, graph },
      { subject, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(subject === UAL ? chain.root : neighbor)}"`, graph },
    ])]);
    await insert(data, [row, EXTRA]);
    await expectLegacyCopy(handler());
    await store.delete([{ ...row, graph: data }]);
    await expectChainMismatch(handler());
    await insert(data, [row]);
    await store.delete([commitment]);
    await expectChainMismatch(handler());
  });

  it('retains a statement used by both the target and a neighboring publication', async () => {
    const graph = contextGraphMetaUri(CG);
    const data = contextGraphDataUri(CG);
    const x = ROWS[0]!, y = { ...x, predicate: 'urn:description' };
    chain.root = computeFlatKCRootV10([x, y], []);
    const mark = (subject: string, root: Uint8Array) => [
      { subject, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject, predicate: DKG + 'entity', object: x.subject, graph },
      { subject, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(root)}"`, graph },
    ];
    await store.insert([
      ...mark(UAL, chain.root), ...mark(UAL + '1', computeFlatKCRootV10([x], [])),
      ...mark(UAL + '2', computeFlatKCRootV10([EXTRA], [])),
    ]);
    await insert(data, [x, y, EXTRA]);
    await expectLegacyCopy(handler());
    await store.delete([{ ...y, graph: data }]);
    await expectChainMismatch(handler());
  });

  it('retains four of five independently anchored statements when only one is extraneous', async () => {
    const graph = contextGraphMetaUri(CG);
    const data = contextGraphDataUri(CG);
    const target = Array.from({ length: 4 }, (_, i) => ({ ...ROWS[0]!, predicate: `urn:field:${i}` }));
    const all = [...target, EXTRA];
    const mark = (subject: string, root: Uint8Array) => [
      { subject, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject, predicate: DKG + 'entity', object: EXTRA.subject, graph },
      { subject, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(root)}"`, graph },
    ];
    chain.root = computeFlatKCRootV10(target, []);
    await store.insert([
      ...mark(UAL, chain.root),
      ...all.flatMap((row, i) => mark(`urn:owner:${i}`, computeFlatKCRootV10([row], []))),
    ]);
    await insert(data, all);
    await expectLegacyCopy(handler());
    await store.delete([{ ...target[1]!, graph: data }]);
    await expectChainMismatch(handler());
  });

  it('requests recovery when a missing row is masked by a multi-statement neighbor', async () => {
    const graph = contextGraphMetaUri(CG);
    const data = contextGraphDataUri(CG);
    const x = ROWS[0]!, y = { ...x, predicate: 'urn:description' };
    const other = UAL + '1';
    const neighbor = [EXTRA, { ...EXTRA, predicate: 'urn:title' }];
    chain.root = computeFlatKCRootV10([x, y], []);
    const neighborRoot = computeFlatKCRootV10(neighbor, []);
    await store.insert([UAL, other].flatMap(subject => [
      { subject, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject, predicate: DKG + 'entity', object: x.subject, graph },
      { subject, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(subject === UAL ? chain.root : neighborRoot)}"`, graph },
    ]));
    await insert(data, [x, y, ...neighbor]);
    // Neither two-statement publication is attributable from the mixed graph alone.
    await expectChainMismatch(handler());
    const replica = contextGraphDataUri(CG, ON_CHAIN_CG.toString());
    await insert(replica, [x, y]);
    await expectLegacyCopy(handler());
    await store.delete([{ ...y, graph: data }, { ...y, graph: replica }]);
    await expectChainMismatch(handler());
  });

  it.each(['ual', 'token', 'split'])('requires the last private commitment if a positive count survives (%s)', async layout => {
    const graph = contextGraphMetaUri(CG);
    const subject = layout === 'ual' ? UAL : UAL + '/1';
    const row = ROWS[0]!;
    const secret = new Uint8Array(32).fill(26);
    chain.root = computeFlatKCRootV10([row], [secret]);
    const commitment = { subject, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(secret)}"`, graph };
    const count = { subject, predicate: DKG + 'privateTripleCount',
      object: layout === 'split' ? '"1"' : '"1"^^<http://www.w3.org/2001/XMLSchema#integer>',
      graph: layout === 'split' ? contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) : graph };
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      ...(subject === UAL ? [] : [{ subject, predicate: DKG + 'partOf', object: UAL, graph }]),
      { subject, predicate: DKG + 'entity', object: row.subject, graph },
      commitment, count,
    ]);
    await insert(contextGraphDataUri(CG), [row]);
    await expectLegacyCopy(handler());
    await store.delete([commitment]);
    await expectMissing(handler());
  });

  it.each([true, false])('checks token counts despite a shared direct root and a stale public anchor (split=%s)', async split => {
    const graph = contextGraphMetaUri(CG);
    const row = ROWS[0]!;
    const token = UAL + '/1';
    const publicRoot = ethers.hexlify(computeFlatKCRootV10([row], []));
    chain.root = computeFlatKCRootV10([row], [new Uint8Array(32).fill(26)]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${publicRoot}"`, graph },
      ...[UAL, UAL + '0', token].map(subject => ({ subject, predicate: DKG + 'entity', object: row.subject, graph })),
      { subject: token, predicate: DKG + 'partOf', object: UAL, graph },
      { subject: token, predicate: DKG + 'privateTripleCount', object: '"1"',
        graph: split ? contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) : graph },
    ]);
    await insert(contextGraphDataUri(CG), [row]);
    await expectMissing(handler());
  });

  it('keeps a declared zero private count on the public fast path', async () => {
    const graph = contextGraphMetaUri(CG);
    const row = ROWS[0]!;
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'entity', object: row.subject, graph },
      { subject: UAL, predicate: DKG + 'privateTripleCount', object: '"0"', graph },
    ]);
    await insert(contextGraphDataUri(CG), [row]);
    chain.root = computeFlatKCRootV10([ROWS[0]!], []);
    await expectLegacyCopy(handler());
  });

  it.each([0, 1])('needs both distinct publisher commitments when member %i loses its root', async lost => {
    const roots = [new Uint8Array(32).fill(15), new Uint8Array(32).fill(27)];
    chain.root = computeFlatKCRootV10([], roots);
    const metadata = generateKCMetadata({
      contextGraphId: CG, ual: UAL, merkleRoot: chain.root, publisherPeerId: 'fixture', timestamp: new Date(),
    }, roots.map((privateMerkleRoot, index) => ({
      kcUal: UAL, rootEntity: ROWS[index]!.subject, tokenId: BigInt(index + 1),
      publicTripleCount: 0, privateTripleCount: 1, privateMerkleRoot,
    })));
    await store.insert([...metadata, {
      subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph: contextGraphMetaUri(CG),
    }]);
    await expectLegacyCopy(handler());
    const removed = metadata.filter(q => q.predicate === DKG + 'privateMerkleRoot' &&
      q.object.includes(ethers.hexlify(roots[lost]!).slice(2)));
    expect(removed.length).toBeGreaterThan(0);
    await store.delete(removed);
    await expectMissing(handler());
  });

  it('verifies a private-only token even when another asset uses its subject', async () => {
    const graph = contextGraphMetaUri(CG);
    const secret = new Uint8Array(32).fill(27);
    chain.root = computeFlatKCRootV10([], [secret]);
    const link = { subject: UAL + '/1', predicate: DKG + 'entity', object: EXTRA.subject, graph };
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      { ...link, predicate: DKG + 'partOf', object: UAL }, link,
      { ...link, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(secret)}"` },
    ]);
    const other = UAL + '0';
    const merkleRoot = computeFlatKCRootV10([EXTRA], []);
    await store.insert([
      { subject: other, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: other, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(merkleRoot)}"`, graph },
      { subject: other, predicate: DKG + 'entity', object: EXTRA.subject, graph },
    ]);
    const publicCopy = () => legacyPublishedPresence(store, { ...asset, ual: other, merkleRoot });
    await insert(contextGraphDataUri(CG), [EXTRA]);
    const target = handler();
    await expectLegacyCopy(target);
    expect((await publicCopy()).status).toBe('present');
    await store.delete([{ ...EXTRA, graph: contextGraphDataUri(CG) }]);
    await expectLegacyCopy(target);
    expect((await publicCopy()).status).toBe('missing');
    chain.root = computeFlatKCRootV10([ROWS[2]!], [secret]);
    await expect(reconcile(target)).resolves.toBe('no-swm');
    await store.delete([link]);
    await expectMissing(target);
  });

  it('checks only the requested asset when two UALs share metadata and data graphs', async () => {
    const graph = contextGraphMetaUri(CG);
    const other = UAL + '0';
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'entity', object: ROWS[0]!.subject, graph },
      { subject: other, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: other, predicate: DKG + 'entity', object: ROWS[1]!.subject, graph },
      { subject: other, predicate: DKG + 'entity', object: ROWS[2]!.subject, graph },
    ]);
    await insert(contextGraphDataUri(CG), ROWS.slice(1, 2));
    const target = handler();
    await expectMissing(target);
    await insert(contextGraphDataUri(CG), ROWS.slice(0, 1));
    chain.root = computeFlatKCRootV10([ROWS[0]!], []);
    await expectLegacyCopy(target);
  });

  it('does not settle a mixed layout on token roots alone', async () => {
    await listMixedMembership();
    await insert(contextGraphDataUri(CG), ROWS.slice(1));
    await expect(classify(handler())).resolves.toEqual({ kind: 'none' });
    await expect(reconcile(handler())).resolves.toBe('no-swm');
  });

  it('requests missing legacy data without a share and settles only after every root arrives', async () => {
    await listMixedMembership();
    const target = handler();
    await insert(contextGraphDataUri(CG), [{ ...EXTRA, subject: 'urn:other' }]);
    await expectMissing(target);
    await insert(contextGraphDataUri(CG), ROWS.slice(0, 1));
    await expect(classify(target)).resolves.toEqual({ kind: 'none' });
    await insert(contextGraphDataUri(CG, ON_CHAIN_CG.toString()), ROWS.slice(1));
    await expectLegacyCopy(target);
  });

  it.each(['classify', 'reconcile'])('does not settle after losing the last link during %s', async operation => {
    const graph = contextGraphMetaUri(CG);
    const link = { subject: UAL + '/1', predicate: DKG + 'entity', object: ROWS[0]!.subject, graph };
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { ...link, predicate: DKG + 'partOf', object: UAL }, link,
    ]);
    await insert(contextGraphDataUri(CG), ROWS);
    const query = store.query.bind(store);
    const reads: string[] = [];
    vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
      const result = await query(sparql, opts);
      if (opts?.source === 'agent.finalization.legacyRoute') {
        expect(result.type === 'bindings' && result.bindings.some(row => row.detail !== undefined)).toBe(true);
        const held = await query(`ASK { GRAPH <${graph}> { <${link.subject}> <${link.predicate}> <${link.object}> } }`);
        expect(held).toEqual({ type: 'boolean', value: true });
        reads.push('discovery');
        await store.delete([link]);
      }
      if (opts?.source === 'agent.finalization.legacyPresence') reads.push('presence');
      return result;
    });
    if (operation === 'classify') await expect(classify(handler())).resolves.toEqual({ kind: 'none' });
    else await expect(reconcile(handler())).resolves.toBe('no-swm');
    expect(reads).toEqual(['discovery', 'presence']);
  });

  it.each(['classify', 'reconcile'])('uses membership and data from one snapshot during %s', async operation => {
    const meta = contextGraphMetaUri(CG);
    const data = contextGraphDataUri(CG);
    const copy = (row: Quad) => `
      GRAPH <${meta}> { <${UAL}> <${DKG}entity> <${row.subject}> }
      GRAPH <${data}> { <${row.subject}> <${row.predicate}> ${row.object} }`;
    await store.insert([{ subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph: meta }]);
    chain.root = computeFlatKCRootV10([ROWS[1]!], []);
    await store.update(`INSERT DATA { ${copy(ROWS[0]!)} }`);
    const query = store.query.bind(store);
    let replaced = false;
    vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
      const result = await query(sparql, opts);
      const snapshot = operation === 'reconcile'
        ? opts?.source === 'agent.finalization.legacyPrivateMembers' && sparql.includes('BIND("child" AS ?kind)')
        : sparql.includes(UAL) && sparql.includes(DKG + 'rootEntity');
      if (!replaced && snapshot) {
        replaced = true;
        // Replace membership and payload together. A second read of the old
        // root would now see no data, even though both copies are complete.
        await store.update(`DELETE { ${copy(ROWS[0]!)} } INSERT { ${copy(ROWS[1]!)} } WHERE {}`);
      }
      return result;
    });
    const target = handler();
    if (operation === 'reconcile') {
      await expect(reconcile(target)).resolves.toBe('no-swm');
      expect(replaced).toBe(true);
      await expect(reconcile(target)).resolves.toBe('already-confirmed');
    } else {
      for (let visit = 0; visit < 2; visit++) {
        await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'legacy' });
        expect(replaced).toBe(true);
      }
    }
    expect(await query(`ASK { ${copy(ROWS[0]!)} }`)).toEqual({ type: 'boolean', value: false });
    expect(await query(`ASK { ${copy(ROWS[1]!)} }`)).toEqual({ type: 'boolean', value: true });
  });

  it.each(['before', 'member', 'marker', 'namespace'])(
    'rechecks a private member and its routing evidence in the last snapshot (%s)', async change => {
      const graph = contextGraphMetaUri(CG);
      const marker = { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph };
      const label = { subject: UAL, predicate: DKG + 'subGraphName', object: '"other"', graph };
      const member = UAL + '/2';
      const privateRoot = new Uint8Array(32).fill(23);
      const priv = { subject: member, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot)}"`, graph };
      const linked = { subject: member, predicate: DKG + 'entity', object: ROWS[1]!.subject, graph };
      const pub = { ...ROWS[0]!, graph: contextGraphDataUri(CG) };
      chain.root = computeFlatKCRootV10([pub], [privateRoot]);
      await store.insert([
        pub, marker, linked, priv, { ...priv, subject: UAL },
        { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
        { subject: UAL, predicate: DKG + 'rootEntity', object: pub.subject, graph },
        { subject: member, predicate: DKG + 'partOf', object: UAL, graph },
      ]);
      const target = handler();
      await expectLegacyCopy(target);
      if (change === 'before') {
        await store.delete([linked]);
        await expectMissing(target);
        return;
      }
      const query = store.query.bind(store);
      let changed = false;
      vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
        if (!changed && opts?.source === 'agent.finalization.legacyPrivateMembers') {
          changed = true;
          if (change === 'namespace') await store.insert([label]);
          else await store.delete([change === 'marker' ? marker : linked]);
        }
        return query(sparql, opts);
      });
      await expect(classify(target)).resolves.toEqual({ kind: change === 'member' ? 'none' : 'present' });
      expect(changed).toBe(true);
      await store.delete([label]);
      await store.insert([marker, linked]);
      changed = false;
      await expect(reconcile(target)).resolves.toBe(change === 'member' ? 'no-swm' : 'unverified');
      expect(changed).toBe(true);
    },
  );

  it.each(['marker', 'renamed', 'added', 'removed', 'ambiguous'])(
    'defers if the marker or inferred namespace changes before the final read (%s)', async change => {
      const graph = contextGraphMetaUri(CG);
      const label = { subject: UAL, predicate: DKG + 'subGraphName', object: '"original"', graph };
      const marker = { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) };
      await listMixedMembership();
      if (change !== 'added') await store.insert([label]);
      await insert(contextGraphSubGraphUri(CG, 'original'), ROWS);
      await insert(contextGraphDataUri(CG), ROWS);
      const query = store.query.bind(store);
      let changed = false;
      vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
        if (!changed && opts?.source === 'agent.finalization.legacyPresence') {
          changed = true;
          if (change === 'marker') await store.delete([marker]);
          if (change === 'removed' || change === 'renamed') await store.delete([label]);
          if (change !== 'marker' && change !== 'removed') await store.insert([{ ...label, object: '"other"' }]);
        }
        return query(sparql, opts);
      });
      const target = handler();
      await expect(classify(target)).resolves.toEqual({ kind: 'present' });
      expect(changed).toBe(true);
      // Reinstate the original snapshot and make the same change during reconciliation.
      await store.delete([{ ...label, object: '"other"' }]);
      await store.insert(change === 'added' ? [marker] : [marker, label]);
      changed = false;
      await expect(reconcile(target)).resolves.toBe('unverified');
      expect(changed).toBe(true);
    },
  );
});
