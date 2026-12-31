// SPDX-License-Identifier: Apache-2.0
/**
 * `healStrandedScopedKCs` copies an asset's proof data to the place where the
 * older layout expects it. Graph-scoped assets (content scope version 2) are
 * proven from their own graph, so the step has nothing to do for them and must
 * not ask for them on every pass.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  contextGraphDataUri,
  contextGraphMetaUri,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  MemoryLayer,
} from '@origintrail-official/dkg-core';
import { generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { extractV10KCFromStore } from '@origintrail-official/dkg-random-sampling';
import { OxigraphStore, type Quad, type QueryOptions } from '@origintrail-official/dkg-storage';
import { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { SwmHostModeMethods } from '../src/dkg-agent-swm-host.js';

const DKG = 'http://dkg.io/ontology/';
const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
const CG = 'both-layouts';
const ON_CHAIN_ID = '7';
const META = contextGraphMetaUri(CG);
const SCOPED_META = contextGraphMetaUri(CG, ON_CHAIN_ID);
const AUTHOR = `0x${'11'.repeat(20)}`;
const NOTHING_TO_DO = { status: 'skipped', reason: 'no-work' };

const int = (value: bigint | number): string => `"${value}"^^<${XSD_INTEGER}>`;

/** A confirmed graph-scoped asset as a node holds it: metadata in `_meta`, data in a graph of its own. */
function newerAsset(number: number): { kaId: bigint; ual: string; quads: Quad[] } {
  const scope = createGraphKnowledgeAssetScope(`did:dkg:hardhat:31337/${AUTHOR}/${number}`, 1);
  const kaId = (BigInt(AUTHOR) << 96n) | BigInt(number);
  const assertionGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope);
  return {
    kaId,
    ual: scope.ual,
    quads: [
      { subject: `urn:newer:${number}`, predicate: 'urn:p:value', object: '"newer"', graph: assertionGraph },
      ...generateGraphKnowledgeAssetMetadata({
        ual: scope.ual, contextGraphId: CG, merkleRoot: new Uint8Array(32).fill(1), assertionGraph,
        assertionVersion: scope.assertionVersion, publicTripleCount: 1, accessPolicy: 'public',
        publisherPeerId: '12D3KooWServingPeer', timestamp: new Date(0),
      }, {
        status: 'confirmed',
        confirmation: {
          kind: 'finalized-materialization',
          provenance: { batchId: kaId, materializedVersion: { blockNumber: 100, txIndex: number } },
        },
      }),
    ],
  };
}

/** An asset of the older layout: a root entity in `_meta`, its data in the graph's shared data graph. */
function olderAsset(number: number, scopeVersion?: number): { kaId: bigint; ual: string; quads: Quad[] } {
  // Sorts behind every newer asset, so a page filled with those would hide it.
  const ual = `did:dkg:hardhat:31337/0xffolder/${number}`;
  const root = `urn:older:${number}`;
  const quads: Quad[] = [
    { subject: ual, predicate: `${DKG}batchId`, object: int(number), graph: META },
    { subject: `${ual}/1`, predicate: `${DKG}partOf`, object: ual, graph: META },
    { subject: `${ual}/1`, predicate: `${DKG}rootEntity`, object: root, graph: META },
    { subject: root, predicate: 'urn:p:value', object: '"older"', graph: contextGraphDataUri(CG) },
  ];
  if (scopeVersion !== undefined) {
    quads.push({ subject: ual, predicate: `${DKG}contentScopeVersion`, object: int(scopeVersion), graph: META });
  }
  return { kaId: BigInt(number), ual, quads };
}

describe('healStrandedScopedKCs: only assets of the older layout', () => {
  let store: OxigraphStore;
  let requests: string[];
  let pass: () => Promise<unknown>;

  beforeEach(async () => {
    store = new OxigraphStore();
    requests = [];
    await store.insert([{
      subject: `did:dkg:context-graph:${CG}`,
      predicate: 'https://dkg.network/ontology#ContextGraphOnChainId',
      object: `"${ON_CHAIN_ID}"`,
      graph: 'did:dkg:context-graph:ontology',
    }]);
    const counting = new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (property === 'query' || property === 'update') {
            requests.push((args[1] as QueryOptions | undefined)?.source ?? String(property));
          }
          return value.apply(target, args);
        };
      },
    });
    const agent = {
      store: counting,
      contextGraphBindingState: new ContextGraphBindingState(),
      rsHealCursorByCg: new Map<string, string>(),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    };
    const target = {
      kind: 'subscription',
      sub: { subscribed: true, synced: true, onChainId: ON_CHAIN_ID },
      bindingKind: 'authoritative',
      onChainId: ON_CHAIN_ID,
      onChainCgId: BigInt(ON_CHAIN_ID),
      cursor: { watermark: 0, ahead: new Map(), scanOrdinal: 1 },
      bindingGeneration: 0,
      watermarkBefore: 0,
    };
    pass = () => {
      requests = [];
      return SwmHostModeMethods.prototype.healStrandedScopedKCs.call(agent as never, CG, target as never);
    };
  });

  const scopedSubjects = async (): Promise<string[]> => {
    const result = await store.query(
      `SELECT DISTINCT ?ual WHERE { GRAPH <${SCOPED_META}> { ?ual <${DKG}materializedVersion> ?v } } ORDER BY ?ual`,
    );
    return result.type === 'bindings' ? result.bindings.map((row) => row['ual'] ?? '') : [];
  };
  const prove = (kaId: bigint) => extractV10KCFromStore(store, BigInt(ON_CHAIN_ID), kaId);

  it('asks the store once per pass when the graph only holds a newer asset', async () => {
    const newer = newerAsset(1);
    await store.insert(newer.quads);

    for (let round = 0; round < 2; round += 1) {
      await expect(pass()).resolves.toEqual(NOTHING_TO_DO);
      expect(requests).toEqual(['agent.swm.rsHeal.guard']);
    }
    // The proof needs no copy.
    expect((await prove(newer.kaId)).ual).toBe(newer.ual);
  });

  it('repairs the older assets among more newer ones than a page holds, and leaves the newer ones alone', async () => {
    const newer = Array.from({ length: DKGAgentBase.RS_HEAL_BATCH_SIZE + 1 }, (_, index) => newerAsset(index + 1));
    const missing = olderAsset(501);
    const partlyWritten = olderAsset(502);
    await store.insert([
      ...newer.flatMap((asset) => asset.quads), ...missing.quads, ...partlyWritten.quads,
      // The batch id was copied, the completion version never was.
      { subject: partlyWritten.ual, predicate: `${DKG}batchId`, object: int(502), graph: SCOPED_META },
    ]);
    await expect(prove(missing.kaId)).rejects.toBeTruthy();

    await expect(pass()).resolves.toEqual({ status: 'completed', inspected: 2 });

    expect(await scopedSubjects()).toEqual([missing.ual, partlyWritten.ual]);
    for (const asset of [missing, partlyWritten]) {
      expect((await prove(asset.kaId)).triples).toMatchObject([{ object: '"older"' }]);
    }

    await expect(pass()).resolves.toEqual(NOTHING_TO_DO);
    expect(requests).toEqual(['agent.swm.rsHeal.guard']);
  });

  it.each([0, 1])('still repairs an asset that names content scope version %i', async (scopeVersion) => {
    const older = olderAsset(501, scopeVersion);
    await store.insert(older.quads);

    await expect(pass()).resolves.toEqual({ status: 'completed', inspected: 1 });

    expect(await scopedSubjects()).toEqual([older.ual]);
    expect((await prove(older.kaId)).rootEntities).toEqual(['urn:older:501']);
  });
});
