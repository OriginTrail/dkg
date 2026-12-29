// SPDX-License-Identifier: Apache-2.0

/**
 * The shares of a private graph that a member's node keeps, taken on their authors' word.
 *
 * Only the graph's owner can say which share is whose. A member can pass on a share whose author states it
 * (`share-author-statement.ts` in the publisher): the statement holds for exactly one share, whoever brings its record.
 * So a member that the user names is asked for its records, and of these this node takes the shares that
 *
 *  - an agent on this node's own member list has made and states,
 *  - are not expired by the time that the author states,
 *  - are not here yet, in the same or a later version, and not published here either.
 *
 * Only for these it asks for the content. Each goes the way of a share that its author sent here, which decides against
 * the one that is stored. What the member says beside the statements counts for nothing.
 */

import { contextGraphMetaUri, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, type OperationContext } from '@origintrail-official/dkg-core';
import {
  isShareStatementOf, isWorkspaceKnowledgeAssetHeadSubject, MAX_STATEMENTS_PER_SHARE, readShareStatement, SHARE_STATEMENT_PREDICATE,
  workspaceKnowledgeAssetHeadSubject, workspaceOperationSubject, workspacePublicQuadsDigest, type ShareStatementTerms, type SharedMemoryApplyOutcome,
} from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { createMainThreadTimeSlice } from '../../main-thread-time-slice.js';
import { discoverSwmRecoverySubGraphNames } from '../graph-scoped-swm-recovery.js';
import { stripMetadataLiteral } from '../metadata-literal.js';
import { operationPublishedAtMs } from '../swm-operation-timestamp-reader.js';
import type { SyncWorkAdmission } from '../work-admission.js';
import type { SyncPhase } from '../auth/request-build.js';
import type { SyncPageFetchOptions, SyncPageResult } from './page-fetch.js';

const DKG = 'http://dkg.io/ontology/';
/** Rows of the member's records that are held at a time, and what they may take: enough for tens of thousands of shares. */
export const MEMBER_RECORD_MAX_ROWS = 1_000_000;
export const MEMBER_RECORD_MAX_HEAP_BYTES = 512 * 1024 * 1024;
/** Shares looked up in the store with one question. */
const LOOK_UP_BATCH = 200;
/** Rows of one record that are read: an honest one has some twenty, and one for each peer on its list. */
const MAX_ROWS_PER_RECORD = 2_000;
/** Records that a head can name: the author's share, and copies of it that a node signed for. */
const MAX_OPERATIONS_PER_HEAD = 4;
/** Statements that don't hold cost a signature check each. After so many the other records count as unproven. */
export const MAX_FAILED_STATEMENTS = 1_000;
/** Contents that the member didn't give, or not as stated, before it is asked for no more. */
export const MAX_FAILED_CONTENTS = 5;

export interface MemberProvenSharesInput {
  readonly ctx: OperationContext;
  readonly remotePeerId: string;
  readonly contextGraphId: string;
  /** The deployment this node's chain names; without it no statement holds. */
  readonly deploymentId: string | undefined;
  /** The agents on this node's own list of the graph's members. */
  readonly members: readonly string[];
  /** How long this node keeps a share; 0 for ever. */
  readonly ttlMs: number;
  /** False where the graph's own scope comes from a catalog and only its sub-graphs from shares. */
  readonly includeRootScope: boolean;
  readonly createDeadline: () => number;
  readonly admit: (deadline: number) => SyncWorkAdmission;
  readonly fetchSyncPages: (
    ctx: OperationContext, remotePeerId: string, contextGraphId: string, includeSharedMemory: boolean, phase: SyncPhase, graphUri: string,
    deadline: number, options?: SyncPageFetchOptions,
  ) => Promise<SyncPageResult>;
  readonly deleteCheckpoint: (key: string) => void;
  readonly store: Pick<TripleStore, 'query'>;
  readonly apply: (terms: ShareStatementTerms, statement: Uint8Array, quads: readonly Quad[]) => Promise<SharedMemoryApplyOutcome>;
  readonly now?: () => number;
}

export interface MemberProvenSharesResult {
  /** Public triples of the shares that were taken. */
  readonly insertedTriples: number;
  readonly fetchedMetaTriples: number;
  readonly fetchedDataTriples: number;
  readonly takenShares: number;
  /** Shares of members that are not here and that no statement of their author proves. */
  readonly withoutProof: number;
  /** Whether every proven share of the member was looked at to its end. */
  readonly completed: boolean;
  /** Why the member's content of a proven share could not be read, for the last one where it could not. */
  readonly error?: string;
}

interface Candidate {
  readonly metaGraph: string;
  readonly headSubject: string;
  readonly kaUal: string;
  readonly version: bigint;
  readonly records: readonly { readonly terms: ShareStatementTerms; readonly statements: readonly Uint8Array[]; readonly snapshotRef: string }[];
}

export async function takeMemberProvenShares(input: MemberProvenSharesInput): Promise<MemberProvenSharesResult> {
  const { contextGraphId } = input;
  const slice = createMainThreadTimeSlice({ sliceMs: 25, maxIterations: 64 });
  const meta = await fetchOnce(input, 'meta', contextGraphSharedMemoryMetaUri(contextGraphId), {
    forceFreshSession: true, maxAcceptedQuads: MEMBER_RECORD_MAX_ROWS, maxAcceptedHeapBytesEstimate: MEMBER_RECORD_MAX_HEAP_BYTES,
  });
  // What came before the time ran out is as good as the rest: each share is proven by itself.
  let completed = meta.completed;
  const offered = await notHeldYet(input, await readCandidates(input, meta.quads, slice));

  let [failedStatements, withoutProof, failedContents] = [0, 0, 0];
  let [insertedTriples, fetchedDataTriples, takenShares] = [0, 0, 0];
  let error: string | undefined;
  for (const candidate of offered) {
    let proven: { terms: ShareStatementTerms; statement: Uint8Array; snapshotRef: string } | undefined;
    for (const { terms, statements, snapshotRef } of candidate.records) {
      for (const statement of statements) {
        if (proven !== undefined || failedStatements >= MAX_FAILED_STATEMENTS) break;
        if (isShareStatementOf(input.deploymentId, terms, statement)) proven = { terms, statement, snapshotRef };
        else failedStatements += 1;
        await slice();
      }
    }
    if (proven === undefined) {
      withoutProof += 1;
      continue;
    }
    if (failedContents >= MAX_FAILED_CONTENTS) break;
    if (!input.admit(input.createDeadline()).canAdmitWork()) {
      completed = false;
      break;
    }
    let content: readonly Quad[];
    try {
      content = await fetchContent(input, proven.terms, proven.snapshotRef);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      completed = false;
      failedContents += 1;
      continue;
    }
    fetchedDataTriples += content.length;
    const outcome = await input.apply(proven.terms, proven.statement, content);
    if (outcome.applied) {
      takenShares += 1;
      insertedTriples += content.length;
    } else if (outcome.retryable) {
      completed = false;
    }
  }
  return { insertedTriples, fetchedMetaTriples: meta.quads.length, fetchedDataTriples, takenShares, withoutProof, completed, ...(error === undefined ? {} : { error }) };
}

/** One fetch from the start, whose cursor is not kept: a later call starts again, and skips what is here by then. */
async function fetchOnce(
  input: MemberProvenSharesInput, phase: 'meta' | 'snapshot', graphUri: string, options: SyncPageFetchOptions,
): Promise<SyncPageResult> {
  const deadline = input.createDeadline();
  const result = await input.fetchSyncPages(input.ctx, input.remotePeerId, input.contextGraphId, true, phase, graphUri, deadline, {
    ...options, recovery: true, workAdmission: input.admit(deadline),
  });
  input.deleteCheckpoint(result.checkpointKey);
  return result;
}

/** The public triples that the author states. Throws when the member gives others, or not all of them. */
async function fetchContent(input: MemberProvenSharesInput, terms: ShareStatementTerms, snapshotRef: string): Promise<readonly Quad[]> {
  if (terms.publicTripleCount === 0) return [];
  const result = await fetchOnce(input, 'snapshot', '', { snapshotRef, maxAcceptedQuads: terms.publicTripleCount });
  const quads = result.quads.map((quad) => ({ ...quad, graph: '' }));
  if (!result.completed || quads.length !== terms.publicTripleCount || workspacePublicQuadsDigest(quads) !== terms.publicDigest) {
    throw new Error(`the peer did not give the content of ${terms.kaUal} version ${terms.assertionVersion}`);
  }
  return quads;
}

/** The current shares in the member's records that this node could take, each with the records its head names. */
async function readCandidates(input: MemberProvenSharesInput, rows: readonly Quad[], slice: () => Promise<void> | undefined): Promise<Candidate[]> {
  const { contextGraphId } = input;
  const rootGraph = contextGraphSharedMemoryMetaUri(contextGraphId);
  /** The records of each scope that this node takes shares for; the rows of other graphs are passed over. */
  const scopes = new Map<string, { subGraphName?: string; taken: boolean; subjects: Map<string, Quad[]> }>();
  for (const row of rows) {
    await slice();
    let scope = scopes.get(row.graph);
    if (scope === undefined) {
      const [subGraphName] = discoverSwmRecoverySubGraphNames({ contextGraphId, metaQuads: [row] });
      scope = { subGraphName, taken: row.graph === rootGraph ? input.includeRootScope : subGraphName !== undefined, subjects: new Map() };
      scopes.set(row.graph, scope);
    }
    if (!scope.taken) continue;
    const known = scope.subjects.get(row.subject);
    if (known === undefined) scope.subjects.set(row.subject, [row]);
    else if (known.length < MAX_ROWS_PER_RECORD) known.push(row);
  }
  const members = new Set(input.members.map((member) => member.toLowerCase()));
  const oldest = input.ttlMs > 0 ? (input.now ?? Date.now)() - input.ttlMs : -Infinity;
  const candidates: Candidate[] = [];
  for (const [metaGraph, { subGraphName, subjects }] of scopes) {
    for (const [headSubject, headRows] of subjects) {
      await slice();
      if (!isWorkspaceKnowledgeAssetHeadSubject(headSubject)) continue;
      const operationIds = [...new Set(valuesOf(headRows, 'shareOperationId'))].slice(0, MAX_OPERATIONS_PER_HEAD);
      const records = operationIds.flatMap((id) => {
        const record = readRecord(contextGraphId, subGraphName, id, subjects);
        return record && workspaceKnowledgeAssetHeadSubject(record.terms.kaUal) === headSubject ? [record] : [];
      }).filter(({ author, terms }) => members.has(author) && terms.timestampMs > oldest);
      const version = records.map(({ terms }) => BigInt(terms.assertionVersion)).reduce((most, one) => (one > most ? one : most), 0n);
      const current = records.filter(({ terms }) => BigInt(terms.assertionVersion) === version);
      if (current.length > 0) candidates.push({ metaGraph, headSubject, kaUal: current[0]!.terms.kaUal, version, records: current });
    }
  }
  return candidates;
}

function valuesOf(rows: readonly Quad[], name: string): string[] {
  return rows.filter((row) => row.predicate === `${DKG}${name}`).map((row) => stripMetadataLiteral(row.object).trim());
}

/** The terms of a share as its record has them, or nothing for a record that is none of a share in this graph. */
function readRecord(contextGraphId: string, subGraphName: string | undefined, shareOperationId: string, subjects: ReadonlyMap<string, readonly Quad[]>) {
  try {
    const subject = workspaceOperationSubject(contextGraphId, shareOperationId);
    const rows = subjects.get(subject) ?? [];
    const one = (name: string): string | undefined => valuesOf(rows, name)[0];
    const accessPolicy = one('accessPolicy') as ShareStatementTerms['accessPolicy'] | undefined;
    const [publicDigest, publisherPeerId, count] = [one('publicQuadsDigest'), one('publisherPeerId'), Number(one('publicQuadsCount'))];
    const { ual, assertionVersion, agentAddress } = createGraphKnowledgeAssetScope(one('kaUal') ?? '', one('assertionVersion') ?? '');
    if (!publicDigest || !publisherPeerId || !accessPolicy || !Number.isSafeInteger(count) || count < 0 || one('contextGraphId') !== contextGraphId) return undefined;
    const terms: ShareStatementTerms = {
      contextGraphId, subGraphName, kaUal: ual, assertionVersion, publicDigest, publicTripleCount: count,
      privateMerkleRoot: one('privateMerkleRoot'), privateTripleCount: Number(one('privateTripleCount') ?? 0),
      timestampMs: operationPublishedAtMs(rows, subject), publisherPeerId, shareOperationId, accessPolicy, allowedPeers: valuesOf(rows, 'allowedPeer'),
    };
    const statements = rows.filter((row) => row.predicate === SHARE_STATEMENT_PREDICATE).slice(0, MAX_STATEMENTS_PER_SHARE)
      .flatMap((row) => readShareStatement(row.object) ?? []);
    return { terms, statements, author: agentAddress.toLowerCase(), snapshotRef: one('publicSnapshotRef') ?? publicDigest };
  } catch {
    return undefined;
  }
}

/** A stored version; 0 for a row that has none. */
function versionOf(object: string | undefined): bigint {
  const value = stripMetadataLiteral(object ?? '');
  return /^\d+$/u.test(value) ? BigInt(value) : 0n;
}

/** Leaves out each share that is here, itself or in a later version, and each version that is published here. */
async function notHeldYet(input: MemberProvenSharesInput, candidates: readonly Candidate[]): Promise<Candidate[]> {
  const rowsOf = async (query: string): Promise<Record<string, string>[]> => {
    const result = await input.store.query(query, { source: 'agent.memberProvenShares.held' });
    return result.type === 'bindings' ? result.bindings : [];
  };
  const open: Candidate[] = [];
  const byGraph = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const others = byGraph.get(candidate.metaGraph);
    if (others) others.push(candidate);
    else byGraph.set(candidate.metaGraph, [candidate]);
  }
  for (const [metaGraph, inGraph] of byGraph) {
    for (let from = 0; from < inGraph.length; from += LOOK_UP_BATCH) {
      const batch = inGraph.slice(from, from + LOOK_UP_BATCH);
      const heads = await rowsOf(`SELECT ?subject ?version ?operation WHERE { GRAPH <${metaGraph}> {
        VALUES ?subject { ${batch.map(({ headSubject }) => `<${headSubject}>`).join(' ')} }
        ?subject <${DKG}assertionVersion> ?version . ?subject <${DKG}shareOperationId> ?operation .
      } }`);
      const published = await rowsOf(`SELECT ?subject ?version WHERE { GRAPH <${contextGraphMetaUri(input.contextGraphId)}> {
        VALUES ?subject { ${batch.map(({ kaUal }) => `<${kaUal}>`).join(' ')} }
        ?subject <${DKG}status> "confirmed" . ?subject <${DKG}assertionVersion> ?version .
      } }`);
      const latest = new Map<string, bigint>();
      const atLeast = (subject: string, version: bigint): void => { if (version > (latest.get(subject) ?? 0n)) latest.set(subject, version); };
      const operations = new Set<string>();
      for (const row of heads) {
        // The share itself, or another one of its version, which the handler compares with it.
        atLeast(row['subject']!, versionOf(row['version']) - 1n);
        operations.add(`${row['subject']} ${versionOf(row['version'])} ${stripMetadataLiteral(row['operation'] ?? '')}`);
      }
      for (const row of published) atLeast(`${row['subject']}`, versionOf(row['version']));
      open.push(...batch.filter(({ headSubject, kaUal, version, records }) => (
        (latest.get(headSubject) ?? 0n) < version && (latest.get(kaUal) ?? 0n) < version
        && !records.some(({ terms }) => operations.has(`${headSubject} ${version} ${terms.shareOperationId}`))
      )));
    }
  }
  return open;
}
