import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { contextGraphDataUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { extractV10KCFromStore } from '@origintrail-official/dkg-random-sampling';
import { DKGAgent } from '../src/dkg-agent.js';
import { SwmHostModeMethods } from '../src/dkg-agent-swm-host.js';
import { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import { copyStrandedMetadata, noteRsHealTry, RS_HEAL_WAIT_FIRST_MS, RS_HEAL_WAIT_MAX_MS, rsHealWaits } from '../src/internal/rs-heal-metadata-copy.js';

const DKG = 'http://dkg.io/ontology/';
const CG = 'older-assets', ON_CHAIN = '7';
const UAL = 'did:dkg:hardhat:31337/0xpub/4';
const legacyMeta = contextGraphMetaUri(CG), scopedMeta = contextGraphMetaUri(CG, ON_CHAIN), rootData = contextGraphDataUri(CG);
const row = (subject: string, predicate: string, object: string, graph = legacyMeta): Quad => ({ subject, predicate: `${DKG}${predicate}`, object, graph });

let store: OxigraphStore;
beforeEach(() => { store = new OxigraphStore(); });
afterEach(async () => { vi.restoreAllMocks(); vi.useRealTimers(); await store.close(); });

/** An asset with several roots: parts that point at it, and a numbered part that only names its entity. */
async function seed(roots: number) {
  const quads: Quad[] = [row(UAL, 'batchId', '"4"^^<http://www.w3.org/2001/XMLSchema#integer>'), row(UAL, 'materializedVersion', '"9:1"')];
  for (let n = 1; n <= roots; n += 1) {
    const root = `urn:root:${n}`;
    quads.push(row(UAL, 'rootEntity', root), row(`${UAL}/${n}`, 'tokenId', `"${n}"`), { subject: root, predicate: 'urn:value', object: `"${n}"`, graph: rootData });
    if (n > 1) quads.push(row(`${UAL}/${n}`, 'partOf', UAL), row(`${UAL}/${n}`, 'rootEntity', root));
  }
  // The next asset's name starts with the same characters; a part elsewhere points at this one.
  quads.push(row(`${UAL}2`, 'batchId', '"42"'), row(`${UAL}2/1`, 'partOf', `${UAL}2`), row('urn:elsewhere', 'partOf', UAL));
  await store.insert(quads);
}
const rowsOf = async (graph: string) => {
  const result = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
  return result.type === 'bindings' ? result.bindings.map(({ s, p, o }) => `${s} ${p} ${o}`).sort() : [];
};
function healer(warn: (ctx: unknown, message: string) => void = () => undefined) {
  const agent = Object.assign(Object.create(DKGAgent.prototype) as object, {
    store, config: { nodeRole: 'edge' }, contextGraphBindingState: new ContextGraphBindingState(),
    localContextGraphProvenance: { hasLocalCreate: () => false }, rsHealCursorByCg: new Map<string, string>(),
    log: { info: () => undefined, warn, error: () => undefined },
  });
  const target = { kind: 'subscription', sub: { subscribed: true, synced: true, onChainId: ON_CHAIN }, bindingKind: 'authoritative',
    onChainId: ON_CHAIN, onChainCgId: BigInt(ON_CHAIN), cursor: { watermark: 0, ahead: new Map(), scanOrdinal: 1 }, bindingGeneration: 0, watermarkBefore: 0 };
  return () => SwmHostModeMethods.prototype.healStrandedScopedKCs.call(agent as never, CG, target as never);
}

it('copies the rows of the asset and of all its parts, by name, and nothing of another asset', async () => {
  await seed(3);
  const updates = vi.spyOn(store, 'update');
  await healer()();
  const expected = (await rowsOf(legacyMeta)).filter(line => line.startsWith(`${UAL} `) || line.startsWith(`${UAL}/`));
  expect(await rowsOf(scopedMeta)).toEqual(expected);
  const metadataCopies = updates.mock.calls.map(([sparql]) => sparql).filter(sparql => sparql.includes(legacyMeta));
  expect(metadataCopies).toHaveLength(1);
  expect(metadataCopies[0]).toContain(`VALUES ?s { <${UAL}> `);
  expect(metadataCopies[0]).not.toContain('STRSTARTS');
  await store.insert([{ subject: `did:dkg:context-graph:${CG}`, predicate: 'https://dkg.network/ontology#ContextGraphOnChainId',
    object: `"${ON_CHAIN}"`, graph: 'did:dkg:context-graph:ontology' }]);
  expect((await extractV10KCFromStore(store, BigInt(ON_CHAIN), 4n)).leaves.length).toBe(3);
});

it('copies an asset with many parts in several steps and marks it complete only after the last', async () => {
  await seed(450);
  const steps: string[] = [];
  let fail = true;
  const copy = () => copyStrandedMetadata({ store, queryOptions: {}, legacyMeta, scopedMeta, ual: UAL, rootCount: 450,
    version: { blockNumber: 9, txIndex: 1 }, canApply: () => true, update: async sparql => {
      steps.push(sparql.slice(0, 11));
      if (fail && steps.length === 3) throw new Error('interrupted');
      await store.update(sparql);
    } });
  const marker = async () => (await rowsOf(scopedMeta)).filter(line => line.includes('materializedVersion'));
  await store.insert([row(UAL, 'materializedVersion', '"1:0"', scopedMeta)]);
  await expect(copy()).rejects.toThrow('interrupted');
  expect(await marker()).toEqual([]);
  // What proofs read of the parts copied so far stays in place, and the next try completes it.
  expect((await rowsOf(scopedMeta)).length).toBeGreaterThan(400);
  fail = false; steps.length = 0;
  await copy();
  expect(steps).toEqual(['DELETE WHER', 'INSERT { GR', 'INSERT { GR', 'INSERT { GR', 'INSERT DATA']);
  expect(await marker()).toHaveLength(1);
  expect(await rowsOf(scopedMeta)).toHaveLength((await rowsOf(legacyMeta)).filter(line => line.startsWith(`${UAL} `) || line.startsWith(`${UAL}/`)).length);
});

it.each([0, 1, 2, 3])('writes nothing more once the graph left its binding (after check %i)', async checks => {
  await seed(1);
  let left = checks;
  const sent: string[] = [];
  await copyStrandedMetadata({ store, queryOptions: {}, legacyMeta, scopedMeta, ual: UAL, rootCount: 1,
    version: { blockNumber: 9, txIndex: 1 }, canApply: () => (left -= 1) >= 0, update: async sparql => { sent.push(sparql); } });
  expect(sent).toHaveLength(checks);
});

it('waits longer after each try that ran into the time limit, and not after another error', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await seed(1);
  const warnings: string[] = [];
  const heal = healer((_ctx, message) => warnings.push(message));
  const original = store.update.bind(store);
  let error: Error | undefined = Object.assign(new Error('update timed out'), { code: 'STORE_OPERATION_TIMEOUT' });
  const updates = vi.spyOn(store, 'update').mockImplementation(async (...args) => { if (error) throw error; await original(...args); });
  const tried = async () => { const before = updates.mock.calls.length; await heal(); return updates.mock.calls.length > before; };
  for (const minutes of [60, 120, 240]) {
    expect(await tried()).toBe(true);
    expect(warnings.at(-1)).toContain(`next try in ${minutes} min`);
    vi.setSystemTime(Date.now() + minutes * 60_000 - 1);
    expect(await tried()).toBe(false);
    vi.setSystemTime(Date.now() + 1);
  }
  error = new Error('connection reset');
  expect(await tried()).toBe(true);
  expect(warnings.at(-1)).not.toContain('next try');
  error = undefined;
  expect(await tried()).toBe(true);
  expect((await rowsOf(scopedMeta)).some(line => line.includes('materializedVersion'))).toBe(true);
});

it('limits the wait and the number of assets that wait', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const agent = {}, timeout = { code: 'STORE_OPERATION_TIMEOUT' };
  expect(rsHealWaits(agent, 'first')).toBe(false);
  expect(noteRsHealTry(agent, 'first', timeout)).toBe(RS_HEAL_WAIT_FIRST_MS);
  for (let n = 0; n < 6; n += 1) noteRsHealTry(agent, 'first', timeout);
  expect(noteRsHealTry(agent, 'first', timeout)).toBe(RS_HEAL_WAIT_MAX_MS);
  for (let n = 0; n < 5_000; n += 1) noteRsHealTry(agent, `asset:${n}`, timeout);
  expect(rsHealWaits(agent, 'first')).toBe(false);
  expect(rsHealWaits(agent, 'asset:0')).toBe(true);
  noteRsHealTry(agent, 'asset:0');
  expect(rsHealWaits(agent, 'asset:0')).toBe(false);
});
