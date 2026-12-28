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
  file: { hash: string; contextGraphId: string; knownFromContent: boolean },
): Promise<boolean> {
  const reader = fileReaderOf(ctx);
  if (reader === undefined || hasOwnExtraction(ctx, reader, file.hash)) return true;
  const { records } = await fileRecords(ctx, file.hash);
  if (records.length === 0) return file.knownFromContent;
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
  const { records, namedBy } = await fileRecords(ctx, hash);
  if (records.some((record) => isReader(ctx, record.agentAddress, reader))) return { outcome: 'allowed' };
  // Files that are not imports (a memory turn) have no record: the asset of the agent names them.
  if (records.length === 0) return { outcome: namedBy.some((author) => isReader(ctx, author, reader)) ? 'allowed' : 'refused' };
  let unavailable: StoredFileAccess | undefined;
  for (const id of new Set(records.filter((record) => record.shared).map((record) => record.contextGraphId))) {
    const admission = await withRpcUsageSite(CONTEXT_GRAPH_AUTHORITY_RPC_SITES.query, async () => admitContextGraphReadCaller(
      await denyUnheldContextGraphRead(ctx.agent, id,
        await ctx.agent.resolveContextGraphReadAuthority(id, { callerAgentAddress: reader }), { accessDenied: 'error' }), reader));
    if (admission.outcome === 'admitted') return { outcome: 'allowed' };
    if (admission.outcome === 'unavailable') unavailable = admission;
  }
  return unavailable ?? { outcome: 'refused' };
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
