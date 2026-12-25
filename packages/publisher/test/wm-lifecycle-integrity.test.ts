import { describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { ASSERTION_SEAL_PREDICATES, TypedEventBus, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, PrivateContentStore } from '@origintrail-official/dkg-storage';
import { assertionScopedGraphUri } from '../src/assertion-scoped-graphs.js';
import { DKGPublisher } from '../src/dkg-publisher.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

const CG = 'wm-integrity';
const NAME = 'draft';
const AGENT = `0x${'11'.repeat(20)}`;
const DKG = 'http://dkg.io/ontology/';

async function fixture(allocateKaNumber?: () => Promise<{ number: bigint; reservedUal: string }>) {
  const store = new OxigraphStore();
  const publisher = new DKGPublisher({
    store, chain: new MockChainAdapter(), eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(),
  });
  await publisher.assertionCreate(CG, NAME, AGENT, undefined, { allocateKaNumber });
  return { store, publisher };
}

describe('Working Memory lifecycle integrity', () => {
  it.each([
    ['state', 'promoted'],
    ['memoryLayer', 'SWM'],
  ])('rejects duplicate %s rows as store damage without mutating the draft', async (predicate, value) => {
    const { store, publisher } = await fixture();
    await store.insert([{
      subject: assertionLifecycleUri(CG, AGENT, NAME), predicate: `${DKG}${predicate}`,
      object: `"${value}"`, graph: contextGraphMetaUri(CG),
    }]);
    await expect(publisher.assertionWrite(CG, NAME, AGENT, [{
      subject: 'urn:test:entity', predicate: 'http://schema.org/name', object: '"Rejected"',
    }])).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
    await expect(publisher.assertionDiscard(CG, NAME, AGENT)).rejects.toMatchObject({
      code: 'KA_WM_LIFECYCLE_CORRUPT',
    });
    expect(await publisher.assertionQuery(CG, NAME, AGENT)).toEqual([]);
    const rows = await store.query(`SELECT ?o WHERE { GRAPH <${contextGraphMetaUri(CG)}> {
      <${assertionLifecycleUri(CG, AGENT, NAME)}> <${DKG}${predicate}> ?o
    } }`);
    expect(rows.type === 'bindings' && rows.bindings).toHaveLength(2);
  });

  it.each(['state', 'layer'])('rejects a non-bindings %s query as store damage', async (variable) => {
    const { store, publisher } = await fixture();
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql, ...args) => {
      if (sparql.includes(`SELECT ?${variable} WHERE`)) return { type: 'boolean', value: false };
      return query(sparql, ...args);
    });
    await expect(publisher.assertionDiscard(CG, NAME, AGENT)).rejects.toMatchObject({
      code: 'KA_WM_LIFECYCLE_CORRUPT',
    });
  });

  it('keeps a missing lifecycle row as a caller precondition', async () => {
    const { store, publisher } = await fixture();
    await store.deleteByPattern({
      subject: assertionLifecycleUri(CG, AGENT, NAME), predicate: `${DKG}state`,
      graph: contextGraphMetaUri(CG),
    });
    await expect(publisher.assertionDiscard(CG, NAME, AGENT)).rejects.toMatchObject({
      code: 'KA_WM_LIFECYCLE_REQUIRED',
    });
  });

  it('says that there is nothing to discard under a name that was never used', async () => {
    const { store, publisher } = await fixture();
    const before = await store.countQuads();
    await expect(publisher.assertionDiscard(CG, 'never-used', AGENT)).rejects.toMatchObject({
      code: 'KA_NOT_FOUND', message: expect.stringContaining('"never-used" was not found'),
    });
    await expect(publisher.assertionWrite(CG, 'never-used', AGENT, [])).rejects.toMatchObject({ code: 'LEGACY_KA_READ_ONLY' });
    expect(await store.countQuads()).toBe(before);
    await publisher.assertionDiscard(CG, NAME, AGENT);
  });

  const older = contextGraphAssertionUri(CG, AGENT, 'older');
  it.each([
    ['contents', { subject: 'urn:test:entity', predicate: 'urn:p', object: '"kept"', graph: older }],
    ['contents in a named graph', { subject: 'urn:test:entity', predicate: 'urn:p', object: '"kept"', graph: assertionScopedGraphUri(older, 'urn:named') }],
    ['a record without a scope version', { subject: assertionLifecycleUri(CG, AGENT, 'older'), predicate: `${DKG}state`, object: '"created"', graph: contextGraphMetaUri(CG) }],
    ['rows under its name', { subject: older, predicate: `${DKG}sourceFileHash`, object: '"keccak256:older"', graph: contextGraphMetaUri(CG) }],
  ])('refuses to discard an asset of an older version that has only %s', async (_what, quad) => {
    const { store, publisher } = await fixture();
    await store.insert([quad]);
    const before = await store.countQuads();
    await expect(publisher.assertionDiscard(CG, 'older', AGENT)).rejects.toMatchObject({ code: 'LEGACY_KA_READ_ONLY' });
    expect(await store.countQuads()).toBe(before);
  });

  it('refuses to discard an asset of an older version that has only private contents', async () => {
    const { store, publisher } = await fixture();
    await new PrivateContentStore(store, new GraphManager(store))
      .storeKnowledgeAssetPrivateDraftTriples(CG, AGENT, 'older', [{ subject: 'urn:test:entity', predicate: 'urn:p', object: '"kept"', graph: '' }]);
    await expect(publisher.assertionDiscard(CG, 'older', AGENT)).rejects.toMatchObject({ code: 'LEGACY_KA_READ_ONLY' });
  });

  // The file import records its source under the asset's name in `_meta`, whichever graph holds the draft.
  describe.each([
    ['named after the asset', undefined],
    ['numbered', async () => ({ number: 7n, reservedUal: `did:dkg:mock:31337/${AGENT}/7` })],
  ])('discarding an imported draft whose graph is %s', (_layout, allocateKaNumber) => {
    const importRow = (name: string) => ({
      subject: contextGraphAssertionUri(CG, AGENT, name), predicate: `${DKG}sourceFileHash`,
      object: `"keccak256:${name}"`, graph: contextGraphMetaUri(CG),
    });
    async function importedDraft() {
      const { store, publisher } = await fixture(allocateKaNumber);
      await publisher.assertionWrite(CG, NAME, AGENT, [{
        subject: 'urn:test:entity', predicate: 'http://schema.org/name', object: '"Imported"',
      }]);
      await store.insert([importRow(NAME), importRow('other')]);
      const has = async (name: string) => {
        const { subject, predicate, object, graph } = importRow(name);
        const result = await store.query(`ASK { GRAPH <${graph}> { <${subject}> <${predicate}> ${object} } }`);
        return result.type === 'boolean' && result.value;
      };
      expect([await has(NAME), await has('other')]).toEqual([true, true]);
      return { store, publisher, has };
    }

    it('removes its contents and its import record, and nothing of another asset', async () => {
      const { publisher, has } = await importedDraft();
      await publisher.assertionDiscard(CG, NAME, AGENT);
      expect(await publisher.assertionQuery(CG, NAME, AGENT)).toEqual([]);
      expect([await has(NAME), await has('other')]).toEqual([false, true]);
    });

    it('keeps the record of the same name elsewhere, and says that the draft was discarded', async () => {
      const { store, publisher, has } = await importedDraft();
      const elsewhere = [
        contextGraphAssertionUri(CG, AGENT, NAME, 'code'),
        contextGraphAssertionUri(CG, `0x${'22'.repeat(20)}`, NAME),
        `${contextGraphAssertionUri(CG, AGENT, NAME)}-2`,
      ].map((subject) => ({ ...importRow(NAME), subject }));
      const otherGraph = { ...importRow(NAME), graph: contextGraphMetaUri('wm-integrity-2') };
      await store.insert([...elsewhere, otherGraph]);
      await publisher.assertionDiscard(CG, NAME, AGENT);
      expect(await has(NAME)).toBe(false);
      const left = await store.query(`SELECT ?g ?s WHERE { GRAPH ?g { ?s <${DKG}sourceFileHash> "keccak256:${NAME}" } }`);
      expect(left.type === 'bindings' && left.bindings.map(({ g, s }) => `${g} ${s}`).sort())
        .toEqual([...elsewhere, otherGraph].map(({ graph, subject }) => `${graph} ${subject}`).sort());
      const state = await store.query(`SELECT ?o WHERE { GRAPH <${contextGraphMetaUri(CG)}> {
        <${assertionLifecycleUri(CG, AGENT, NAME)}> <${DKG}state> ?o } }`);
      expect(state.type === 'bindings' && state.bindings).toEqual([{ o: '"discarded"' }]);
    });

    it('keeps the contents when the metadata clean-up fails', async () => {
      const { store, publisher } = await importedDraft();
      vi.spyOn(store, 'deleteByPattern').mockRejectedValue(new Error('metadata clean-up failed'));
      vi.spyOn(store, 'deleteByPatternWithoutCount').mockRejectedValue(new Error('metadata clean-up failed'));
      await expect(publisher.assertionDiscard(CG, NAME, AGENT)).rejects.toThrow('metadata clean-up failed');
      expect(await publisher.assertionQuery(CG, NAME, AGENT)).toHaveLength(1);
    });
  });

  it.each(['shared', 'published'])('keeps the import record of a %s version when a draft reopened from it is discarded', async (version) => {
    const { store, publisher } = await fixture(async () => ({ number: 7n, reservedUal: `did:dkg:mock:31337/${AGENT}/7` }));
    const subject = contextGraphAssertionUri(CG, AGENT, NAME);
    const graph = contextGraphMetaUri(CG);
    const record = { subject, predicate: `${DKG}sourceFileHash`, object: '"keccak256:kept"', graph };
    const rows = async (predicate: string, of = subject) => {
      const result = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { <${of}> <${predicate}> ?o } }`);
      return result.type === 'bindings' ? result.bindings.map(({ o }) => o) : [];
    };
    await publisher.assertionWrite(CG, NAME, AGENT, [{
      subject: 'urn:test:entity', predicate: 'http://schema.org/name', object: '"Imported"',
    }]);
    await store.insert([record]);
    await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT });
    const [root] = await rows(ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT);
    await publisher.assertionPromote(CG, NAME, AGENT, {});
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    const lifecycle = assertionLifecycleUri(CG, AGENT, NAME);
    if (version === 'published') {
      await store.insert([{ subject: lifecycle, predicate: `${DKG}vmCurrentAssertion`, object: `"${/^"([0-9a-f]+)"/i.exec(root!)![1]}"`, graph }]);
    }
    expect(await publisher.assertionQuery(CG, NAME, AGENT)).toHaveLength(1);
    await publisher.assertionDiscard(CG, NAME, AGENT);
    expect(await publisher.assertionQuery(CG, NAME, AGENT)).toEqual([]);
    expect(await rows(record.predicate)).toEqual([record.object]);
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    expect(await publisher.assertionQuery(CG, NAME, AGENT)).toHaveLength(1);
  });
});
