import { describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGPublisher } from '../src/dkg-publisher.js';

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

    it('keeps the contents when the metadata clean-up fails', async () => {
      const { store, publisher } = await importedDraft();
      vi.spyOn(store, 'deleteByPattern').mockRejectedValue(new Error('metadata clean-up failed'));
      vi.spyOn(store, 'deleteByPatternWithoutCount').mockRejectedValue(new Error('metadata clean-up failed'));
      await expect(publisher.assertionDiscard(CG, NAME, AGENT)).rejects.toThrow('metadata clean-up failed');
      expect(await publisher.assertionQuery(CG, NAME, AGENT)).toHaveLength(1);
    });
  });
});
