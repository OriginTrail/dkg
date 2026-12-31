// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';

import {
  RECIPIENT_KEY_ROUTE_PREDICATES,
  RecipientKeyRouteFence,
} from '../src/internal/recipient-key-route-fence.js';

const AGENT = 'did:dkg:agent:0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
const AGENT_LOWER = AGENT.toLowerCase();
const KEY_IRI = `${AGENT_LOWER}#x25519-0123456789abcdef0123456789abcdef`;
const PROFILE_GRAPH = 'did:dkg:context-graph:agents';
const DATA_GRAPH = 'did:dkg:context-graph:0xabc/proj/assertion/0xdef/notes';
const MEMORY_LAYER = 'http://dkg.io/ontology/memoryLayer';

const quad = (subject: string, predicate: string, graph = PROFILE_GRAPH): Quad => ({
  subject,
  predicate,
  object: '"v"',
  graph,
});

/** A store whose only job is to answer the key-graph scan. */
function scanStore(graphs: string[] | (() => never)): { store: TripleStore; query: ReturnType<typeof vi.fn> } {
  const query = vi.fn(async () => {
    if (typeof graphs === 'function') graphs();
    return { type: 'bindings' as const, bindings: (graphs as string[]).map((g) => ({ g })) };
  });
  return { store: { query } as unknown as TripleStore, query };
}

async function readyFence(graphs: string[] = [PROFILE_GRAPH]): Promise<RecipientKeyRouteFence> {
  const fence = new RecipientKeyRouteFence(scanStore(graphs).store);
  await fence.ensureReady();
  return fence;
}

function moved(fence: RecipientKeyRouteFence, act: () => void): boolean {
  const before = fence.revision;
  act();
  return fence.revision !== before;
}

describe('RecipientKeyRouteFence (GH#3067)', () => {
  describe('key and route predicates', () => {
    it('are exactly the seven the recipient key lookup reads', () => {
      expect([...RECIPIENT_KEY_ROUTE_PREDICATES].sort()).toEqual([
        DKG_ONTOLOGY.DKG_ENCRYPTION_KEY_ALGORITHM,
        DKG_ONTOLOGY.DKG_ENCRYPTION_KEY_PROOF,
        DKG_ONTOLOGY.DKG_ENCRYPTION_KEY_REVOCATION_PROOF,
        DKG_ONTOLOGY.DKG_PEER_ID,
        DKG_ONTOLOGY.DKG_PUBLIC_ENCRYPTION_KEY,
        DKG_ONTOLOGY.DKG_REVOKED_AT,
        DKG_ONTOLOGY.DKG_REVOKED_BY,
      ].sort());
    });
  });

  describe('noteQuads', () => {
    it.each([...RECIPIENT_KEY_ROUTE_PREDICATES])('moves for %s on an agent DID, a lowercase DID and a key IRI', async (predicate) => {
      const fence = await readyFence();
      for (const subject of [AGENT, AGENT_LOWER, KEY_IRI, `<${AGENT}>`]) {
        expect(moved(fence, () => fence.noteQuads([quad(subject, predicate)])), subject).toBe(true);
      }
    });

    it('sees a bracketed predicate', async () => {
      const fence = await readyFence([]);
      const bracketed = { subject: AGENT, predicate: `<${DKG_ONTOLOGY.DKG_PEER_ID}>`, object: '"p"', graph: DATA_GRAPH };
      expect(moved(fence, () => fence.noteQuads([bracketed]))).toBe(true);
    });

    it.each(['urn:dkg:keys{}', `<${DATA_GRAPH}>`, 'urn:g h', '', 'relative-graph'])(
      'does not remember a key fact stored under the graph name %j, which an adapter may store under another one, and lets the next scan name it',
      async (name) => {
        const scan = scanStore([PROFILE_GRAPH]);
        const fence = new RecipientKeyRouteFence(scan.store);
        await fence.ensureReady();
        const unsafe = { subject: AGENT, predicate: DKG_ONTOLOGY.DKG_PEER_ID, object: '"p"', graph: name };

        expect(moved(fence, () => fence.noteQuads([unsafe]))).toBe(true);
        // The graph it landed in is not known, so removing it is not proven harmless.
        expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);

        // The store reports the name it actually used, and the graph list is trusted again.
        scan.query.mockResolvedValue({ type: 'bindings', bindings: [{ g: PROFILE_GRAPH }, { g: DATA_GRAPH }] });
        await fence.ensureReady();
        expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
        expect(moved(fence, () => fence.noteRemoval({ graph: 'urn:dkg:never-held-keys' }))).toBe(false);
      },
    );

    it('treats a write that stores a key fact under such a name as in flight until it settles', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      const settle = fence.begin({ quads: [quad(AGENT, DKG_ONTOLOGY.DKG_PEER_ID, 'urn:dkg:keys{}')] });
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: 'urn:dkg:keys' }))).toBe(true);
      settle('changed');
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: 'urn:dkg:keys' }))).toBe(false);
    });

    it('does not take a bracketed subject for a bare IRI, so it never proves a fact harmless', async () => {
      const fence = await readyFence();
      for (const subject of ['<urn:dkg:share:s1>', `<${AGENT}>`]) {
        expect(moved(fence, () => fence.noteQuads([quad(subject, DKG_ONTOLOGY.DKG_PEER_ID)])), subject).toBe(true);
      }
    });

    it.each([`${DKG_ONTOLOGY.DKG_PEER_ID}{}`, `<${MEMORY_LAYER}>`, 'urn:p q', 'relative-predicate', ''])(
      'treats the predicate %j, which an adapter may store under another name, as a possible key fact',
      async (predicate) => {
        const fence = await readyFence([PROFILE_GRAPH]);
        // On an agent it is a fact, and the graph it lands in is learned.
        const unsafe = { subject: AGENT, predicate, object: '"p"', graph: DATA_GRAPH };
        expect(moved(fence, () => fence.noteQuads([unsafe]))).toBe(true);
        expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
        // On a bare subject that is not an agent, nothing can make it a key fact.
        const elsewhere = { subject: 'urn:dkg:share:s1', predicate, object: '"p"', graph: 'urn:dkg:other' };
        expect(moved(fence, () => fence.noteQuads([elsewhere]))).toBe(false);
      },
    );

    it('moves for a key predicate on a blank node, which a store may turn into a variable that matches an agent', async () => {
      const fence = await readyFence();
      for (const predicate of RECIPIENT_KEY_ROUTE_PREDICATES) {
        expect(moved(fence, () => fence.noteQuads([quad('_:b0', predicate)])), predicate).toBe(true);
      }
      expect(moved(fence, () => fence.noteQuads([quad('_:b0', 'http://schema.org/name')]))).toBe(false);
    });

    it('learns the graph of a blank-node key quad before it is dispatched', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      fence.begin({ quads: [quad('_:b0', DKG_ONTOLOGY.DKG_PEER_ID, DATA_GRAPH)] });
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
    });

    it('does not move for a key predicate on a subject that is not an agent', async () => {
      const fence = await readyFence();
      const quads = [...RECIPIENT_KEY_ROUTE_PREDICATES].flatMap((predicate) => [
        quad('urn:dkg:share:s1', predicate, 'did:dkg:context-graph:0xabc/proj/_shared_memory_meta'),
        quad('did:dkg:context-graph:0xabc/proj', predicate),
        quad('urn:dkg:promote-queue:job:j1', predicate, 'urn:dkg:promote-queue:control-plane'),
      ]);
      expect(moved(fence, () => fence.noteQuads(quads))).toBe(false);
    });

    it('does not move for an agent subject with any other predicate', async () => {
      const fence = await readyFence();
      const quads = [
        quad(AGENT, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'),
        quad(AGENT, 'http://schema.org/name'),
        quad(AGENT, DKG_ONTOLOGY.DKG_ALLOWED_AGENT),
        quad(AGENT, DKG_ONTOLOGY.DKG_ACCESS_POLICY),
      ];
      expect(moved(fence, () => fence.noteQuads(quads))).toBe(false);
      expect(moved(fence, () => fence.noteQuads([]))).toBe(false);
    });

    it('moves once for a mixed batch and remembers every graph that held a fact', async () => {
      const fence = await readyFence([]);
      const before = fence.revision;
      fence.noteQuads([
        quad('urn:x:y', 'http://schema.org/name', 'urn:dkg:other'),
        quad(AGENT, DKG_ONTOLOGY.DKG_PEER_ID, 'urn:dkg:graph-a'),
        quad(AGENT, DKG_ONTOLOGY.DKG_REVOKED_AT, 'urn:dkg:graph-b'),
      ]);
      expect(fence.revision).toBe(before + 1);
      expect(moved(fence, () => fence.noteRemoval({ graph: 'urn:dkg:graph-a' }))).toBe(true);
      expect(moved(fence, () => fence.noteRemoval({ graph: 'urn:dkg:graph-b' }))).toBe(true);
      expect(moved(fence, () => fence.noteRemoval({ graph: 'urn:dkg:other' }))).toBe(false);
    });
  });

  describe('noteRemoval: each proof of harmlessness stands alone', () => {
    it('a bare subject that is not an agent DID proves it, whatever the graph', async () => {
      const fence = await readyFence([PROFILE_GRAPH, DATA_GRAPH]);
      for (const subject of [
        'urn:dkg:promote-queue:job:j1',
        'urn:dkg:publisher:lift-job:l1',
        'urn:dkg:share:s1',
        'did:dkg:base:84532/0x1234567890123456789012345678901234567890/7',
        'did:dkg:context-graph:0xabc/proj/assertion/0xdef/notes',
      ]) {
        expect(moved(fence, () => fence.noteRemoval({ graph: PROFILE_GRAPH, subject })), subject).toBe(false);
      }
    });

    it('a bare predicate that is not a key or route predicate proves it, whatever the graph and subject', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      expect(moved(fence, () => fence.noteRemoval({ graph: PROFILE_GRAPH, predicate: MEMORY_LAYER }))).toBe(false);
      expect(moved(fence, () => fence.noteRemoval({ predicate: 'http://schema.org/name' }))).toBe(false);
      expect(moved(fence, () => fence.noteRemoval({ subject: AGENT, predicate: 'http://schema.org/name' }))).toBe(false);
    });

    it('a graph that never held a key fact proves it once the graphs are known', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH, predicate: DKG_ONTOLOGY.DKG_PEER_ID }))).toBe(false);
    });

    it('does not move for an agent subject in a graph that never held a key fact', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH, subject: AGENT }))).toBe(false);
    });

    it('moves for everything it cannot prove harmless', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      for (const [label, scope] of [
        ['agent DID subject in a key graph', { graph: PROFILE_GRAPH, subject: AGENT }],
        ['key IRI subject in a key graph', { graph: PROFILE_GRAPH, subject: KEY_IRI }],
        ['agent DID subject, graph unknown', { subject: AGENT }],
        ['key predicate, graph unknown', { predicate: DKG_ONTOLOGY.DKG_PEER_ID }],
        ['a graph that holds key facts', { graph: PROFILE_GRAPH }],
        ['nothing named', {}],
        ['a key predicate on a key graph', { graph: PROFILE_GRAPH, predicate: DKG_ONTOLOGY.DKG_REVOKED_AT }],
      ] as const) {
        expect(moved(fence, () => fence.noteRemoval(scope)), label).toBe(true);
      }
    });

    it.each([
      ['an empty subject (a wildcard on some stores)', { subject: '', graph: PROFILE_GRAPH }],
      ['a half-bracketed subject', { subject: `<${AGENT}`, graph: PROFILE_GRAPH }],
      ['a bracketed agent subject', { subject: `<${AGENT}>`, graph: PROFILE_GRAPH }],
      ['a subject with a space', { subject: 'urn:x y', graph: PROFILE_GRAPH }],
      ['a subject with a quote', { subject: 'urn:x"y', graph: PROFILE_GRAPH }],
      ['a subject with braces', { subject: 'urn:x{y}', graph: PROFILE_GRAPH }],
      ['a subject with a pipe', { subject: 'urn:x|y', graph: PROFILE_GRAPH }],
      ['a subject with a backslash', { subject: 'urn:x\\y', graph: PROFILE_GRAPH }],
      ['a subject with a caret', { subject: 'urn:x^y', graph: PROFILE_GRAPH }],
      ['a subject with a backtick', { subject: 'urn:x`y', graph: PROFILE_GRAPH }],
      ['a name without a scheme', { subject: 'relative-name', graph: PROFILE_GRAPH }],
      ['an unsafe predicate', { predicate: 'urn:p q', graph: PROFILE_GRAPH }],
      ['an empty predicate', { predicate: '', graph: PROFILE_GRAPH }],
    ])('does not trust %s as proof', async (_label, scope) => {
      const fence = await readyFence([PROFILE_GRAPH]);
      expect(moved(fence, () => fence.noteRemoval(scope))).toBe(true);
    });

    it('does not trust an empty or unsafe graph even when everything else is known', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      expect(moved(fence, () => fence.noteRemoval({ graph: '' }))).toBe(true);
      expect(moved(fence, () => fence.noteRemoval({ graph: 'urn:g h' }))).toBe(true);
      expect(moved(fence, () => fence.noteRemoval({ graph: '<urn:g' }))).toBe(true);
      expect(moved(fence, () => fence.noteRemoval({ graph: 'relative-graph' }))).toBe(true);
      expect(moved(fence, () => fence.noteRemoval({ graph: `<${DATA_GRAPH}>` }))).toBe(true);
    });
  });

  describe('which graphs hold key facts', () => {
    it('is untrusted until the scan has run, so a bare graph proves nothing', () => {
      const fence = new RecipientKeyRouteFence(scanStore([]).store);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
    });

    it('reads a graph the store reports in angle brackets under its bare name', async () => {
      const fence = await readyFence([`<${PROFILE_GRAPH}>`, `<${DATA_GRAPH}>`]);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
      expect(moved(fence, () => fence.noteRemoval({ graph: 'urn:dkg:never-held-keys' }))).toBe(false);
    });

    it('does not trust a scan whose answer is not a list of bindings', async () => {
      const query = vi.fn(async () => ({ type: 'boolean' as const, boolean: true }));
      const fence = new RecipientKeyRouteFence({ query } as unknown as TripleStore);
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
    });

    it('stays untrusted when the scan fails, never throws into the caller, and recovers on the next attempt', async () => {
      let failing = true;
      const query = vi.fn(async () => {
        if (failing) throw new Error('store busy');
        return { type: 'bindings' as const, bindings: [{ g: PROFILE_GRAPH }] };
      });
      const fence = new RecipientKeyRouteFence({ query } as unknown as TripleStore);
      await expect(fence.ensureReady()).resolves.toBeUndefined();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
      failing = false;
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
      expect(query).toHaveBeenCalledTimes(2);
    });

    it('shares one scan between concurrent callers and does not rescan once trusted', async () => {
      const { store, query } = scanStore([PROFILE_GRAPH]);
      const fence = new RecipientKeyRouteFence(store);
      await Promise.all([fence.ensureReady(), fence.ensureReady(), fence.ensureReady()]);
      await fence.ensureReady();
      expect(query).toHaveBeenCalledTimes(1);
    });

    it('treats a write that names no quads as making the scan stale, and a stale scan never becomes trusted', async () => {
      const { store, query } = scanStore([PROFILE_GRAPH]);
      const fence = new RecipientKeyRouteFence(store);
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteUnscopedWrite())).toBe(true);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
      await fence.ensureReady();
      expect(query).toHaveBeenCalledTimes(2);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
    });

    it('does not trust a scan that a write naming no quads overtook while it was running', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const query = vi.fn(async () => {
        await gate;
        return { type: 'bindings' as const, bindings: [{ g: PROFILE_GRAPH }] };
      });
      const fence = new RecipientKeyRouteFence({ query } as unknown as TripleStore);
      const scanning = fence.ensureReady();
      fence.begin({ everything: true });
      release();
      await scanning;
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
    });

    it('does not trust a scan that ran while an UPDATE was still in flight, and trusts one after it settled', async () => {
      const mutation = { everything: true };
      const { store, query } = scanStore([PROFILE_GRAPH]);
      const fence = new RecipientKeyRouteFence(store);
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);

      const settle = fence.begin(mutation);
      await fence.ensureReady();
      // The scan could not have seen what the write is about to add.
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);

      fence.noteUnscopedWrite();
      settle();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
      expect(query.mock.calls.length).toBeGreaterThanOrEqual(3);
    });

    it.each(['unchanged', 'changed'] as const)('trusts the scan again after an opaque write that settled as %s', async (outcome) => {
      const fence = await readyFence([PROFILE_GRAPH]);
      fence.begin({ everything: true })(outcome);
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
    });

    it('never trusts a scan again after an opaque write whose outcome is unknown, because it may still commit', async () => {
      const { store, query } = scanStore([PROFILE_GRAPH]);
      const fence = new RecipientKeyRouteFence(store);
      await fence.ensureReady();
      fence.begin({ everything: true })('indeterminate');
      const scans = query.mock.calls.length;
      await fence.ensureReady();
      await fence.ensureReady();
      expect(query.mock.calls.length).toBe(scans);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
      // What a subject or a predicate proves does not depend on the graph list.
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH, subject: 'urn:dkg:share:s1' }))).toBe(false);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH, predicate: MEMORY_LAYER }))).toBe(false);
    });

    it('does not trust a scan that was still running when an opaque write settled with an unknown outcome', async () => {
      let finishScan!: () => void;
      const scanning = new Promise<void>((resolve) => { finishScan = resolve; });
      const query = vi.fn(async () => {
        await scanning;
        return { type: 'bindings' as const, bindings: [{ g: PROFILE_GRAPH }] };
      });
      const fence = new RecipientKeyRouteFence({ query } as unknown as TripleStore);

      const settle = fence.begin({ everything: true });
      const ready = fence.ensureReady();
      settle('indeterminate');
      finishScan();
      await ready;

      // The scan began while the write was pending and ended after it settled, so nothing
      // marks it stale, but the write may still commit into a graph the scan has not seen.
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
    });

    describe('after an update of unknown outcome that named its graphs', () => {
      const OTHER_GRAPH = 'urn:dkg:never-held-keys';
      const update = (...writtenGraphs: string[]) => ({ everything: true, writtenGraphs });

      it('counts those as key graphs for good, and trusts the next scan for the others', async () => {
        const { store, query } = scanStore([PROFILE_GRAPH]);
        const fence = new RecipientKeyRouteFence(store);
        await fence.ensureReady();
        expect(moved(fence, () => fence.begin(update(DATA_GRAPH, 'urn:dkg:second'))('indeterminate'))).toBe(true);
        expect(moved(fence, () => fence.noteRemoval({ graph: OTHER_GRAPH })), 'before a scan').toBe(true);
        for (const scans of [2, 3]) {
          await fence.ensureReady();
          expect(query).toHaveBeenCalledTimes(scans);
          expect(moved(fence, () => fence.noteRemoval({ graph: OTHER_GRAPH }))).toBe(false);
          for (const graph of [DATA_GRAPH, 'urn:dkg:second', PROFILE_GRAPH]) expect(moved(fence, () => fence.noteRemoval({ graph }))).toBe(true);
          fence.begin(update(OTHER_GRAPH))('changed');
        }
        // What was read before the late commit is not kept.
        await fence.ensureReady();
        expect(fence.cacheable).toBe(false);
      });

      it('trusts no scan that ran beside it, and none while another update is open', async () => {
        let finishScan!: () => void;
        const scanning = new Promise<void>((resolve) => { finishScan = resolve; });
        const query = vi.fn(async () => { await scanning; return { type: 'bindings' as const, bindings: [{ g: PROFILE_GRAPH }] }; });
        const fence = new RecipientKeyRouteFence({ query } as unknown as TripleStore);
        const [first, second] = [fence.begin(update(DATA_GRAPH)), fence.begin(update('urn:dkg:second'))];
        const ready = fence.ensureReady();
        first('indeterminate');
        finishScan();
        await ready;
        expect(moved(fence, () => fence.noteRemoval({ graph: OTHER_GRAPH }))).toBe(true);
        await fence.ensureReady();
        expect(moved(fence, () => fence.noteRemoval({ graph: OTHER_GRAPH }))).toBe(true);
        second('indeterminate');
        await fence.ensureReady();
        expect(moved(fence, () => fence.noteRemoval({ graph: OTHER_GRAPH }))).toBe(false);
        for (const graph of [DATA_GRAPH, 'urn:dkg:second']) expect(moved(fence, () => fence.noteRemoval({ graph }))).toBe(true);
      });

      it('counts a removal of such a graph that is in flight', async () => {
        const fence = await readyFence();
        const settleRemoval = fence.begin({ removals: [{ graph: DATA_GRAPH }] });
        expect(fence.hasPendingWrites).toBe(false);
        fence.begin(update(DATA_GRAPH))('indeterminate');
        await fence.ensureReady();
        expect(fence.hasPendingWrites).toBe(true);
        expect(moved(fence, settleRemoval)).toBe(true);
        expect(fence.hasPendingWrites).toBe(false);
      });

      it.each([
        ['no graph', update()],
        ['a graph in brackets', update(DATA_GRAPH, `<${OTHER_GRAPH}>`)],
        ['an empty name', update(DATA_GRAPH, '')],
        ['quads beside its graphs', { ...update(DATA_GRAPH), quads: [quad('urn:x:s', MEMORY_LAYER, OTHER_GRAPH)] }],
      ])('never trusts a scan again when it named %s', async (_label, mutation) => {
        const fence = await readyFence();
        fence.begin(mutation)('indeterminate');
        await fence.ensureReady();
        expect(moved(fence, () => fence.noteRemoval({ graph: OTHER_GRAPH }))).toBe(true);
      });
    });

    describe('while a removal empties a graph whose key no scan has seen', () => {
      const removals = [['the graph', { graph: DATA_GRAPH }], ['the rows of its agent', { graph: DATA_GRAPH, subject: AGENT }]] as const;
      const roster = [AGENT.slice('did:dkg:agent:'.length)];
      /** Each scan answers what the store holds when it is asked; `null` lets it fail. */
      async function fenceOverScans() {
        const state: { graphs: string[] | null } = { graphs: [PROFILE_GRAPH] };
        const fence = new RecipientKeyRouteFence({ query: async () => {
          if (!state.graphs) throw new Error('busy');
          return { type: 'bindings' as const, bindings: state.graphs.map((g) => ({ g })) };
        } } as unknown as TripleStore);
        await fence.ensureReady();
        return { fence, state };
      }
      const current = (fence: RecipientKeyRouteFence, revision: number) => [[], roster].map((agents) => fence.isCurrentFor(revision, agents));
      const addsTheKey = { everything: true, writtenGraphs: [DATA_GRAPH] };
      const OTHER = 'urn:dkg:ledger';

      const timeouts = ['never', 'before', 'between', 'after'].flatMap((when) => (when === 'never' ? [[when, [OTHER]]] : [[when, [OTHER]], [when, undefined]]) as [string, string[] | undefined][]);
      describe.each(timeouts)('(another update times out: %s, its graphs: %s)', (when, writtenGraphs) => {
        const timesOut = async (fence: RecipientKeyRouteFence, now: string) => {
          if (now === when) fence.begin({ everything: true, writtenGraphs })('indeterminate');
        };
        const listIsTrusted = when !== 'after' && (when === 'never' || writtenGraphs !== undefined);

        it.each(removals)('refuses who read the key when the removal of %s began before a scan', async (_name, removal) => {
          const { fence, state } = await fenceOverScans();
          await timesOut(fence, 'before');
          await fence.ensureReady();
          fence.begin(addsTheKey)('changed');
          state.graphs = null;
          await fence.ensureReady();
          const read = fence.revision;
          const settle = fence.begin({ removals: [removal] });
          await timesOut(fence, 'between');
          state.graphs = [PROFILE_GRAPH];
          await fence.ensureReady();
          expect(current(fence, read), 'in flight').toEqual([false, false]);
          const afterTheScan = fence.revision;
          await timesOut(fence, 'after');
          settle();
          expect(current(fence, read), 'settled').toEqual([false, false]);
          expect(current(fence, afterTheScan), 'whoever read after the scan').toEqual([listIsTrusted, listIsTrusted]);
        });

        it.each(removals)('refuses who read the key when an update added it while the removal of %s was in flight', async (_name, removal) => {
          const { fence, state } = await fenceOverScans();
          await timesOut(fence, 'before');
          await fence.ensureReady();
          const settle = fence.begin({ removals: [removal] });
          fence.begin(addsTheKey)('changed');
          state.graphs = null;
          await fence.ensureReady();
          const read = fence.revision;
          await timesOut(fence, 'between');
          state.graphs = [PROFILE_GRAPH];
          await fence.ensureReady();
          expect(current(fence, read), 'in flight').toEqual([false, false]);
          const afterTheScan = fence.revision;
          await timesOut(fence, 'after');
          settle();
          expect(current(fence, read), 'settled').toEqual([false, false]);
          expect(current(fence, afterTheScan), 'whoever read after the scan').toEqual([listIsTrusted, listIsTrusted]);
        });
      });

      it('keeps what was read beside a steady flow of updates that end well and removals that overlap them', async () => {
        const { fence } = await fenceOverScans();
        let settle = () => {};
        for (let round = 0; round < 5; round += 1) {
          fence.begin({ everything: true, writtenGraphs: [OTHER] })('changed');
          const settleNext = fence.begin({ removals: [{ graph: `${DATA_GRAPH}/${round}` }] });
          await fence.ensureReady();
          const read = fence.revision;
          settle();
          settleNext();
          settle = fence.begin({ removals: [{ graph: `${DATA_GRAPH}/${round}/next` }] });
          expect(current(fence, read), `round ${round}`).toEqual([true, true]);
        }
      });

      it('counts a removal whose graph the scan finds to hold a key', async () => {
        const { fence, state } = await fenceOverScans();
        fence.begin(addsTheKey)('changed');
        const settle = fence.begin({ removals: [{ graph: DATA_GRAPH }] });
        state.graphs = [PROFILE_GRAPH, DATA_GRAPH];
        await fence.ensureReady();
        const read = fence.revision;
        expect(current(fence, read)).toEqual([false, false]);
        settle();
        expect(current(fence, read)).toEqual([false, false]);
      });

      it('keeps what was read when the update beside it named other graphs', async () => {
        const { fence } = await fenceOverScans();
        const settle = fence.begin({ removals: [{ graph: DATA_GRAPH }] });
        fence.begin({ everything: true, writtenGraphs: ['urn:dkg:ledger'] })('changed');
        const read = fence.revision;
        await fence.ensureReady();
        settle();
        expect(current(fence, read)).toEqual([true, true]);
      });

      it('moves once for a write that names a key and removes such a graph', async () => {
        const { fence, state } = await fenceOverScans();
        fence.noteUnscopedWrite();
        state.graphs = null;
        const before = fence.revision;
        fence.begin({ quads: [quad(AGENT, DKG_ONTOLOGY.DKG_PEER_ID)], removals: [{ graph: DATA_GRAPH }] })('changed');
        expect(fence.revision).toBe(before + 1);
      });
    });

    it('keeps trusting the scan after a write that named every graph and whose outcome is unknown', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      fence.begin({ quads: [quad(AGENT, DKG_ONTOLOGY.DKG_PEER_ID, DATA_GRAPH)] })('indeterminate');
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
      expect(moved(fence, () => fence.noteRemoval({ graph: 'urn:dkg:never-held-keys' }))).toBe(false);
    });

    it('trusts the scan again after a write that changed nothing has settled', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      const settle = fence.begin({ everything: true });
      settle();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
    });

    it('releases a write once however often it is settled, and not before every write has settled', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      const first = fence.begin({ everything: true });
      const second = fence.begin({ everything: true });
      first();
      first();
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
      second();
      await fence.ensureReady();
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
    });

    it('learns the graph of an inserting write before it commits, so no removal of that graph is missed in between', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
      const before = fence.revision;
      fence.begin({ quads: [quad(AGENT, DKG_ONTOLOGY.DKG_PEER_ID, DATA_GRAPH)] });
      expect(fence.revision).toBe(before);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(true);
    });

    it('would miss that removal if the insert were only noted once it had settled (control)', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
      expect(moved(fence, () => fence.noteQuads([quad(AGENT, DKG_ONTOLOGY.DKG_PEER_ID, DATA_GRAPH)]))).toBe(true);
    });

    it('does not learn a graph from a write that adds no key fact', async () => {
      const fence = await readyFence([PROFILE_GRAPH]);
      fence.begin({ quads: [quad('urn:x:y', 'http://schema.org/name', DATA_GRAPH), quad(AGENT, 'http://schema.org/name', DATA_GRAPH)] });
      expect(moved(fence, () => fence.noteRemoval({ graph: DATA_GRAPH }))).toBe(false);
    });
  });

  describe('a removal in flight that only its graph proves harmless', () => {
    const keyWrite = (graph = DATA_GRAPH) => ({ quads: [quad(AGENT, DKG_ONTOLOGY.DKG_PUBLIC_ENCRYPTION_KEY, graph)] });

    it.each([
      // Settled, so the only write still in flight is the removal.
      ['a key write on its graph has settled', (fence: RecipientKeyRouteFence) => { fence.begin(keyWrite())('changed'); }],
      ['a key write on its graph was dispatched and changed nothing', (fence: RecipientKeyRouteFence) => { fence.begin(keyWrite())('unchanged'); }],
      ['a key fact of its graph is noted directly', (fence: RecipientKeyRouteFence) => { fence.noteQuads(keyWrite().quads); }],
    ])('is a pending key write once %s', async (_how, gainKey) => {
      const fence = await readyFence();
      const settle = fence.begin({ removals: [{ graph: DATA_GRAPH }] });
      expect(fence.hasPendingWrites).toBe(false);
      expect(fence.cacheable).toBe(true);
      gainKey(fence);
      expect(fence.hasPendingWrites).toBe(true);
      expect(fence.cacheable).toBe(false);
      settle('changed');
      expect(fence.hasPendingWrites).toBe(false);
    });

    it('is a pending key write once a scan finds a key fact in its graph', async () => {
      const graphs = [PROFILE_GRAPH];
      const fence = new RecipientKeyRouteFence(scanStore(graphs).store);
      await fence.ensureReady();
      const settle = fence.begin({ removals: [{ graph: DATA_GRAPH }] });
      expect(fence.hasPendingWrites).toBe(false);
      // Something opaque changed the store, and the next scan finds a key fact in the graph being removed.
      graphs.push(DATA_GRAPH);
      fence.noteUnscopedWrite();
      await fence.ensureReady();
      expect(fence.hasPendingWrites).toBe(true);
      expect(moved(fence, () => settle('changed'))).toBe(true);
      expect(fence.hasPendingWrites).toBe(false);
      expect(fence.cacheable).toBe(true);
    });

    it('is counted once, however many of its graphs gain a key fact', async () => {
      const fence = await readyFence();
      const settle = fence.begin({ removals: [{ graph: DATA_GRAPH }, { graph: 'urn:dkg:graph:second' }] });
      fence.begin(keyWrite())('changed');
      fence.begin(keyWrite('urn:dkg:graph:second'))('changed');
      expect(fence.hasPendingWrites).toBe(true);
      settle('changed');
      expect(fence.hasPendingWrites).toBe(false);
      // The count is back at zero, not below it: a later key write is pending while it is in flight.
      const later = fence.begin(keyWrite());
      expect(fence.hasPendingWrites).toBe(true);
      later('changed');
      expect(fence.hasPendingWrites).toBe(false);
      expect(fence.cacheable).toBe(true);
    });

    it('ends memoizing when its outcome is unknown after its graph gained a key fact', async () => {
      const fence = await readyFence();
      const settle = fence.begin({ removals: [{ graph: DATA_GRAPH }] });
      fence.begin(keyWrite())('changed');
      settle('indeterminate');
      expect(fence.hasPendingWrites).toBe(false);
      expect(fence.cacheable).toBe(false);
    });

    it('ends memoizing when a key fact lands in a graph that it may still empty', async () => {
      const fence = await readyFence();
      fence.begin({ removals: [{ graph: DATA_GRAPH }] })('indeterminate');
      expect(fence.cacheable).toBe(true);
      // A key fact elsewhere is not at risk.
      fence.begin(keyWrite('urn:dkg:graph:elsewhere'))('changed');
      expect(fence.cacheable).toBe(true);
      fence.begin(keyWrite())('changed');
      expect(fence.cacheable).toBe(false);
    });

    it.each(['changed', 'unchanged'] as const)('leaves no trace on its graph when it settles %s', async (outcome) => {
      const fence = await readyFence();
      fence.begin({ removals: [{ graph: DATA_GRAPH }] })(outcome);
      fence.begin(keyWrite())('changed');
      expect(fence.hasPendingWrites).toBe(false);
      expect(fence.cacheable).toBe(true);
    });

    it('is not watched when its subject or predicate already proves it harmless', async () => {
      const fence = await readyFence();
      const settle = fence.begin({
        removals: [
          { graph: DATA_GRAPH, subject: 'urn:dkg:job:1' },
          { graph: DATA_GRAPH, predicate: MEMORY_LAYER },
        ],
      });
      fence.begin(keyWrite())('changed');
      expect(fence.hasPendingWrites).toBe(false);
      settle('indeterminate');
      expect(fence.cacheable).toBe(true);
    });

    it('gives up memoizing instead of remembering an unbounded number of graphs', async () => {
      const fence = await readyFence();
      for (let index = 0; index < 256; index += 1) {
        fence.begin({ removals: [{ graph: `urn:dkg:graph:staging:${index}` }] })('indeterminate');
      }
      expect(fence.cacheable).toBe(true);
      fence.begin({ removals: [{ graph: 'urn:dkg:graph:staging:one-more' }] })('indeterminate');
      expect(fence.cacheable).toBe(false);
    });
  });

  describe('against a real store', () => {
    const stores: OxigraphStore[] = [];
    afterEach(async () => {
      await Promise.all(stores.splice(0).map((store) => store.close()));
    });

    it('finds exactly the graphs that hold a key fact on an agent subject', async () => {
      const store = new OxigraphStore();
      stores.push(store);
      await store.insert([
        quad(AGENT, DKG_ONTOLOGY.DKG_PUBLIC_ENCRYPTION_KEY, 'urn:dkg:graph:keys'),
        quad(KEY_IRI, DKG_ONTOLOGY.DKG_REVOKED_AT, 'urn:dkg:graph:revocations'),
        quad('urn:x:not-an-agent', DKG_ONTOLOGY.DKG_PEER_ID, 'urn:dkg:graph:foreign-subject'),
        quad(AGENT, 'http://schema.org/name', 'urn:dkg:graph:other-predicate'),
        quad('urn:x:y', 'http://schema.org/name', 'urn:dkg:graph:plain'),
      ]);
      const fence = new RecipientKeyRouteFence(store);
      await fence.ensureReady();
      const harmless = (graph: string) => !moved(fence, () => fence.noteRemoval({ graph }));
      expect(harmless('urn:dkg:graph:foreign-subject')).toBe(true);
      expect(harmless('urn:dkg:graph:other-predicate')).toBe(true);
      expect(harmless('urn:dkg:graph:plain')).toBe(true);
      expect(harmless('urn:dkg:graph:keys')).toBe(false);
      expect(harmless('urn:dkg:graph:revocations')).toBe(false);
    });
  });
});
