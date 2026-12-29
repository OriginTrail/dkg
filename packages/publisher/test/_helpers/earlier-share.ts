import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { digestInOrderOf, languageDependentRows } from '../../../../scripts/testing/system-language.js';
import { DKGPublisher } from '../../src/dkg-publisher.js';
import { snapshotPath } from '../../src/workspace-snapshot-source.js';
import { FileWorkspacePublicSnapshotStore } from '../../src/workspace-snapshot-store.js';

export const CONTEXT_GRAPH_ID = 'shares-and-languages';
export const AUTHOR = '0x1111111111111111111111111111111111111111';
export const UAL = `did:dkg:otp:20430/${AUTHOR}/7`;
export const PEER = '12D3KooWSharesAndLanguages';
export const ROWS: readonly Quad[] = languageDependentRows('urn:asset:languages');
const DIGEST = 'http://dkg.io/ontology/publicQuadsDigest';

/** A node with files for its snapshots, and a share as `stage` takes it. */
export async function nodeWithShare(folder?: string) {
  const store = new OxigraphStore();
  const files = folder ?? await mkdtemp(join(tmpdir(), 'dkg-share-language-'));
  const publicSnapshotStore = new FileWorkspacePublicSnapshotStore(files, undefined, { gc: { enabled: false } });
  const publisher = new DKGPublisher({
    store,
    chain: { chainId: 'none' } as never,
    eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(),
    publicSnapshotStore,
  });
  const share = {
    contextGraphId: CONTEXT_GRAPH_ID, kaUal: UAL, assertionVersion: '1', shareOperationId: 'queued-share', quads: ROWS,
    privateTripleCount: 0, publisherPeerId: PEER, accessPolicy: 'allowList' as const, allowedPeers: ['peer-a'],
    agentAddress: AUTHOR, timestamp: new Date('2026-12-01T12:00:00.000Z'),
  };
  const graphManager = new GraphManager(store);
  return { files, store, graphManager, publisher, publicSnapshotStore, share, metaGraph: graphManager.sharedMemoryMetaUri(CONTEXT_GRAPH_ID) };
}

/**
 * Turn the shares of `rows` in `node` into what a node with the system language
 * `language` had stored up to 10.2.8: the digest is over the rows in the order
 * of that language, and the file has its name.
 */
export async function asStoredEarlier(node: Awaited<ReturnType<typeof nodeWithShare>>, language: string, rows = ROWS): Promise<string> {
  const [today, earlier] = [digestInOrderOf('en-US', rows), digestInOrderOf(language, rows)];
  if (today === earlier) throw new Error(`${language} sorts the rows like American English here`);
  const found = await node.store.query(`SELECT ?s ?o WHERE { GRAPH <${node.metaGraph}> { ?s <${DIGEST}> ?o } }`);
  if (found.type !== 'bindings') throw new Error('no bindings');
  const old = found.bindings.map(({ s, o }) => ({ subject: s!, predicate: DIGEST, object: o!, graph: node.metaGraph }));
  await node.store.delete(old);
  await node.store.insert(old.map((row) => ({ ...row, object: `"${earlier}"` })));
  await node.publicSnapshotStore.putSnapshot({ digest: earlier, quads: rows });
  await rm(snapshotPath(node.files, today.slice('sha256:'.length), 'nq'));
  return earlier;
}
