// SPDX-License-Identifier: Apache-2.0
// Which stored files and import records a request may read.
//
// An imported file belongs to the agent that imported it. Everybody else reads
// it once that agent has shared or published content that names it, under the
// read rules of the context graph. The node operator reads every file.
import { admitContextGraphReadCaller } from '@origintrail-official/dkg-agent/dist/context-graph-read-authority.js';
import { denyUnheldContextGraphRead } from '@origintrail-official/dkg-agent/dist/unheld-context-graph-read.js';
import {
  CONTEXT_GRAPH_AUTHORITY_RPC_SITES,
  withRpcUsageSite,
} from '@origintrail-official/dkg-chain';
import {
  formatDkgContentHash,
  keccak256ContentHash,
  parseDkgContentHash,
  readImportedFileRecords,
  workingMemoryIdentityRule,
  type ImportedFileRecords,
  type ReadImportedFileRecordsParams,
} from '@origintrail-official/dkg-core';
import { authenticatedAgentAddress, canAdministerNode } from '../../auth.js';
import { MEMORY_TURN_BODY_CHARS } from '../memory-turn.js';
import { actorFromRequestContext, type RequestContext } from './context.js';

/** The agent whose own files the request is limited to; undefined for the node operator. */
export function fileReaderOf(ctx: RequestContext): string | undefined {
  const { authentication } = actorFromRequestContext(ctx);
  return canAdministerNode(authentication) ? undefined : authenticatedAgentAddress(authentication) ?? 'anonymous';
}

/** Whether the import of `assertionUri` was shared or published together with this source file. */
export async function isSharedImport(ctx: RequestContext, assertionUri: string, sourceFileHash: string): Promise<boolean> {
  const { records } = await fileRecords(ctx, sourceFileHash);
  return records.some((record) => record.shared && record.assertionUri === assertionUri);
}

/**
 * Whether the copy on this node may answer a read in one context graph the
 * caller was already admitted to. A copy without any record came from another
 * node; `knownFromContent` says that content of the graph named it.
 */
export async function mayReadLocalCopy(
  ctx: RequestContext,
  file: { hash: string; contextGraphId: string; agentAddress: string; knownFromContent: boolean },
): Promise<boolean> {
  const reader = fileReaderOf(ctx);
  if (reader === undefined || hasOwnExtraction(ctx, reader, file.hash)) return true;
  const { records } = await fileRecords(ctx, file.hash);
  if (records.length === 0) return file.knownFromContent && !isReader(ctx, file.agentAddress, reader);
  return records.some((record) => isReader(ctx, record.agentAddress, reader)
    || (record.shared && record.contextGraphId === file.contextGraphId));
}

export type StoredFileAccess =
  | { outcome: 'allowed' | 'refused' }
  | Extract<ReturnType<typeof admitContextGraphReadCaller>, { outcome: 'unavailable' }>;

/** Whether the caller may read a stored file by its hash alone: one import that allows it is enough. */
export async function resolveStoredFileAccess(ctx: RequestContext, requestedHash: string, bytes: Uint8Array): Promise<StoredFileAccess> {
  const reader = fileReaderOf(ctx);
  if (reader === undefined) return { outcome: 'allowed' };
  const parsed = parseDkgContentHash(requestedHash);
  const hash = parsed?.algo === 'keccak256' ? formatDkgContentHash(parsed.algo, parsed.hex) : keccak256ContentHash(bytes);
  if (hasOwnExtraction(ctx, reader, hash)) return { outcome: 'allowed' };
  const { records, sharedAssets } = await fileRecords(ctx, hash);
  if (records.some((record) => isReader(ctx, record.agentAddress, reader))) return { outcome: 'allowed' };
  let unavailable: StoredFileAccess | undefined;
  const graphs = new Set(records.filter((record) => record.shared).map((record) => record.contextGraphId));
  if (records.length === 0) {
    if (await hasOwnTurn(ctx, reader, hash, bytes)) return { outcome: 'allowed' };
    // The copy came from another node, or its import was replaced: what others shared names it.
    const paths = sharedAssets.filter(({ agentAddress }) => agentAddress === undefined || !isReader(ctx, agentAddress, reader)).map((asset) => asset.contextGraphPath);
    for (const path of new Set(paths)) {
      const id = await contextGraphOfPath(ctx, path);
      if (id !== undefined) graphs.add(id);
    }
  }
  for (const id of graphs) {
    const admission = await withRpcUsageSite(CONTEXT_GRAPH_AUTHORITY_RPC_SITES.query, async () => admitContextGraphReadCaller(
      await denyUnheldContextGraphRead(ctx.agent, id,
        await ctx.agent.resolveContextGraphReadAuthority(id, { callerAgentAddress: reader }), { accessDenied: 'error' }), reader));
    if (admission.outcome === 'admitted') return { outcome: 'allowed' };
    if (admission.outcome === 'unavailable') unavailable = admission;
  }
  return unavailable ?? { outcome: 'refused' };
}

/** A path that is itself a context graph of this node goes by its own rules, otherwise by those of its parent. */
async function contextGraphOfPath(ctx: RequestContext, path: string): Promise<string | undefined> {
  const slash = path.lastIndexOf('/');
  if (slash < 0) return path;
  for (const id of [path, path.slice(0, slash)]) {
    if (ctx.agent.keepsContextGraphLocally(id) || await ctx.agent.contextGraphExists(id)) return id;
  }
  return undefined;
}

/** A memory turn stored without a record: a draft of the agent that holds the whole text of the file. */
async function hasOwnTurn(ctx: RequestContext, reader: string, hash: string, bytes: Uint8Array): Promise<boolean> {
  if (bytes.byteLength > 4 * MEMORY_TURN_BODY_CHARS) return false;
  const text = Buffer.from(bytes).toString('utf8');
  if (text.length === 0 || text.length > MEMORY_TURN_BODY_CHARS) return false;
  const result = await ctx.agent.store.query(`SELECT DISTINCT ?g WHERE { GRAPH ?g {
    ?turn <http://dkg.io/ontology/sourceFile> <urn:dkg:file:${hash}> ; <http://schema.org/description> ${JSON.stringify(text)} } }`,
  { source: 'api.imported_file.turn' });
  return result.type === 'bindings' && result.bindings.some((row) => {
    const author = /\/(?:_working_memory|assertion)\/([^/]+)\/[^/]+$/.exec(row.g ?? '')?.[1];
    return author !== undefined && isReader(ctx, author, reader);
  });
}

function fileRecords(ctx: RequestContext, hash: string): Promise<ImportedFileRecords> {
  return readImportedFileRecords({
    hash,
    query: (sparql) => ctx.agent.store.query(sparql, { source: 'api.imported_file.records' }) as ReturnType<ReadImportedFileRecordsParams['query']>,
  });
}

/** The node keeps its latest imports in memory, also those that failed or still run. */
function hasOwnExtraction(ctx: RequestContext, reader: string, hash: string): boolean {
  for (const [assertionUri, record] of ctx.extractionStatus) {
    if (record.fileHash !== hash && record.mdIntermediateHash !== hash) continue;
    const agent = /\/assertion\/([^/]+)\/[^/]+$/.exec(assertionUri)?.[1];
    if (agent && isReader(ctx, agent, reader)) return true;
  }
  return false;
}

/** One agent in any letter case; the default agent also under the node's peer ID. */
function isReader(ctx: RequestContext, author: string, reader: string): boolean {
  const { ownerOf } = workingMemoryIdentityRule({ defaultAgentAddress: ctx.agent.getDefaultAgentAddress?.(), peerId: ctx.agent.peerId });
  const owner = ownerOf(author.replace(/^did:dkg:agent:/, ''));
  return owner !== undefined && owner === ownerOf(reader.replace(/^did:dkg:agent:/, ''));
}
