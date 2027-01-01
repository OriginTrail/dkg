import { MemoryLayer, contextGraphLayerUri, contextGraphMetaUri, contextGraphWorkspaceMetaGraphUri, createOperationContext } from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { FinalizationHandler } from '../../src/finalization-handler.js';

/**
 * A share from before shares had a record of their own: an operation that names
 * its entities, and the rows in the asset's shared-memory graph. When the chain
 * has exactly this content, the node stores its published copy from it.
 */

export const CG = 'old-shares';
export const ON_CHAIN_CG = 42n;
export const AUTHOR = ethers.getAddress(`0x${'ab'.repeat(20)}`);
export const NUMBER = 187n;
export const KA_ID = (BigInt(AUTHOR) << 96n) | NUMBER;
export const UAL = `did:dkg:otp:20430/${AUTHOR.toLowerCase()}/${NUMBER}`;
export const DKG = 'http://dkg.io/ontology/';
export const LOWER_CASE_SHARE = contextGraphLayerUri(CG, MemoryLayer.SharedWorkingMemory, AUTHOR, NUMBER);
export const CHECKSUM_SHARE = `did:dkg:context-graph:${CG}/_shared_memory/${AUTHOR}/${NUMBER}`;
export const PUBLISHED = contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, AUTHOR, NUMBER);

export const ROWS: Quad[] = ['one', 'two', 'three'].map(name => ({
  subject: `urn:asset:${name}`, predicate: 'urn:predicate:value', object: `"${name}"`, graph: '',
}));
export const EXTRA: Quad = { subject: 'urn:asset:one', predicate: 'urn:predicate:value', object: '"an earlier value"', graph: '' };

export const asset = { contextGraphId: CG, onChainCgId: ON_CHAIN_CG.toString(), ual: UAL, kaId: KA_ID, batchId: KA_ID };
export const classify = (target: FinalizationHandler, subGraphName?: string) =>
  target.classifyChainReconcileLocalCandidate({ ...asset, subGraphName }, createOperationContext('system'));

export function createLegacyAsset() {
  const store = new OxigraphStore();
  const chain: {
    accessPolicy: number;
    leafCount: () => Promise<number>;
    versions: bigint;
    root: Uint8Array;
    latestRoot: () => Promise<Uint8Array>;
  } = {
    accessPolicy: 0, leafCount: async () => ROWS.length, versions: 1n,
    root: computeFlatKCRootV10(ROWS, []), latestRoot: async () => chain.root,
  };

  function handler(options: ConstructorParameters<typeof FinalizationHandler>[2] = {}): FinalizationHandler {
    return new FinalizationHandler(store, {
      chainId: 'otp:20430',
      getKAContextGraphId: async () => ON_CHAIN_CG,
      getMerkleLeafCount: () => chain.leafCount(),
      getMerkleRootCount: async () => chain.versions,
      getLatestMerkleRoot: () => chain.latestRoot(),
      getLatestMerkleRootAuthor: async () => AUTHOR,
      isContextGraphActiveOnChain: async () => true,
      getContextGraphAccessPolicy: async () => chain.accessPolicy,
    } as unknown as ChainAdapter, options);
  }

  async function insert(graph: string, rows: readonly Quad[]): Promise<void> {
    await store.insert(rows.map(row => ({ ...row, graph })));
  }

  /** The rows in the asset's share graph, and the operation that names the entities only. */
  async function seedOldShare(rows: readonly Quad[], graph = CHECKSUM_SHARE): Promise<void> {
    await insert(graph, rows);
    await store.insert(rows.map(row => ({
      subject: 'urn:dkg:share:old', predicate: `${DKG}rootEntity`, object: row.subject, graph: contextGraphWorkspaceMetaGraphUri(CG),
    })));
  }

  async function markPublished(): Promise<void> {
    await store.insert([
      { subject: UAL, predicate: `${DKG}status`, object: '"confirmed"', graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) },
    ]);
  }

  /** A direct link and two token links across the two metadata partitions. */
  async function listMixedMembership(): Promise<void> {
    await markPublished();
    const graph = contextGraphMetaUri(CG);
    await store.insert([
      { subject: UAL, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      ...ROWS.slice(1).flatMap(({ subject }) => [
        { subject: subject + ':token', predicate: DKG + 'partOf', object: UAL, graph },
        { subject: subject + ':token', predicate: DKG + 'rootEntity', object: subject, graph },
      ]),
    ]);
  }

  const reconcile = (target: FinalizationHandler, subGraphName?: string) => target.handleChainReconciledKC({
    ...asset, subGraphName, merkleRoot: chain.root, publisherAddress: AUTHOR, versionBlock: 123,
  }, createOperationContext('system'));
  return { store, chain, handler, insert, seedOldShare, markPublished, listMixedMembership, reconcile };
}
