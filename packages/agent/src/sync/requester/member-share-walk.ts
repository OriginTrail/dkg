// SPDX-License-Identifier: Apache-2.0

/**
 * The records of a member's shares, read in parts.
 *
 * A node lists the heads of a graph's shares first, and then the records that the heads name. So a walk keeps of each head
 * only which records it waits for, and gives a share out once all of these have been read. What no head names is passed over.
 */

import { contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import {
  isWorkspaceKnowledgeAssetHeadSubject, MAX_STATEMENTS_PER_SHARE, readShareStatement, readStatedDigest, SHARE_STATEMENT_PREDICATE,
  workspaceKnowledgeAssetHeadSubject, workspaceOperationSubject, type ShareStatementTerms,
} from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { discoverSwmRecoverySubGraphNames } from '../graph-scoped-swm-recovery.js';
import { estimateQuadHeapBytes } from '../memory-telemetry.js';
import { stripMetadataLiteral } from '../metadata-literal.js';
import { operationPublishedAtMs } from '../swm-operation-timestamp-reader.js';

const DKG = 'http://dkg.io/ontology/';
/** Rows of one record that are read: an honest one has some twenty, and one for each peer on its list. */
const MAX_ROWS_PER_RECORD = 2_000;
/** Records that a head can name: the author's share, and copies of it that a node signed for. */
const MAX_OPERATIONS_PER_HEAD = 4;
/** What the heads that wait for their records may take: some 20 MiB for the 32,000 shares that a node lists at most. */
export const MAX_WAITING_HEAD_BYTES = 32 * 1024 * 1024;
/** An entry for one awaited record beside its text, by estimate. */
const HEAD_ENTRY_BYTES = 300;

/** A share as its record has it. */
interface StatedRecord {
  readonly terms: ShareStatementTerms;
  /** Each with the terms that it has to hold for: the record's, but for the digest where its row names another one. */
  readonly statements: readonly { readonly statement: Uint8Array; readonly terms: ShareStatementTerms }[];
  readonly snapshotRef: string;
}

/** A current share of the member that this node could take, with the records its head names. */
export interface MemberShareCandidate {
  readonly metaGraph: string;
  readonly headSubject: string;
  readonly kaUal: string;
  readonly version: bigint;
  readonly records: readonly StatedRecord[];
}

/** Which of the shares count for this node. */
export interface MemberShareScope {
  readonly contextGraphId: string;
  /** The agents on this node's own list of the graph's members, in lower case. */
  readonly members: ReadonlySet<string>;
  /** The time after which a share must have been made. */
  readonly oldest: number;
  /** False where the graph's own scope comes from a catalog and only its sub-graphs from shares. */
  readonly includeRootScope: boolean;
}

interface WaitingHead {
  readonly metaGraph: string;
  readonly subject: string;
  /** Records that have not come yet. */
  missing: number;
  readonly records: StatedRecord[];
  /** What those that came take. */
  recordBytes: number;
}

export class MemberShareWalk {
  /** The heads by the records they wait for. */
  private readonly awaited = new Map<string, { readonly head: WaitingHead; readonly operationId: string }>();
  private waitingBytes = 0;
  private waitingHeads = 0;
  private passedOverHeads = 0;
  /** The rows of the last subject of a part, which the next part may go on with. */
  private cut: readonly Quad[] = [];

  /** Shares that the member's list names and whose record was not read. */
  get left(): number {
    return this.waitingHeads + this.passedOverHeads;
  }

  /** The shares of which this part has the last record. `ended`: no other part follows. */
  async read(rows: readonly Quad[], ended: boolean, scope: MemberShareScope, slice: () => Promise<void> | undefined): Promise<MemberShareCandidate[]> {
    if (rows.length === 0 && !ended) return [];
    const { contextGraphId } = scope;
    const rootGraph = contextGraphSharedMemoryMetaUri(contextGraphId);
    /** The records of each graph that this node takes shares for; the rows of other graphs are passed over. */
    const graphs = new Map<string, { subGraphName?: string; subjects: Map<string, Quad[]> } | undefined>();
    for (const part of [this.cut, rows]) {
      for (const row of part) {
        await slice();
        if (!graphs.has(row.graph)) {
          const [subGraphName] = discoverSwmRecoverySubGraphNames({ contextGraphId, metaQuads: [row] });
          const taken = row.graph === rootGraph ? scope.includeRootScope : subGraphName !== undefined;
          graphs.set(row.graph, taken ? { subGraphName, subjects: new Map() } : undefined);
        }
        const subjects = graphs.get(row.graph)?.subjects;
        const known = subjects?.get(row.subject);
        if (known === undefined) subjects?.set(row.subject, [row]);
        else if (known.length < MAX_ROWS_PER_RECORD) known.push(row);
      }
    }
    const last = rows.at(-1);
    this.cut = [];
    if (last !== undefined && !ended) {
      const subjects = graphs.get(last.graph)?.subjects;
      this.cut = subjects?.get(last.subject) ?? [];
      subjects?.delete(last.subject);
    }
    for (const [metaGraph, graph] of graphs) {
      for (const [subject, headRows] of graph?.subjects ?? []) {
        await slice();
        if (isWorkspaceKnowledgeAssetHeadSubject(subject)) this.waitFor(contextGraphId, metaGraph, subject, headRows);
      }
    }
    const complete: MemberShareCandidate[] = [];
    for (const [metaGraph, graph] of graphs) {
      for (const [subject, recordRows] of graph?.subjects ?? []) {
        await slice();
        const awaited = this.awaited.get(`${metaGraph} ${subject}`);
        if (awaited === undefined) continue;
        this.awaited.delete(`${metaGraph} ${subject}`);
        this.waitingBytes -= bytesOf(metaGraph, subject);
        const { head, operationId } = awaited;
        head.missing -= 1;
        const record = readRecord(contextGraphId, graph?.subGraphName, operationId, subject, recordRows);
        if (
          record && workspaceKnowledgeAssetHeadSubject(record.terms.kaUal) === head.subject
          && scope.members.has(record.author) && record.terms.timestampMs > scope.oldest
        ) this.keep(head, record, recordRows);
        if (head.missing === 0) complete.push(...this.giveOut(head));
      }
    }
    if (ended) {
      for (const head of new Set([...this.awaited.values()].map((awaited) => awaited.head))) {
        await slice();
        if (head.records.length > 0) complete.push(...this.giveOut(head));
      }
    }
    return complete;
  }

  /** Remember which records the head names. */
  private waitFor(contextGraphId: string, metaGraph: string, subject: string, rows: readonly Quad[]): void {
    const head: WaitingHead = { metaGraph, subject, missing: 0, records: [], recordBytes: 0 };
    const operationIds = [...new Set(valuesOf(rows, 'shareOperationId'))].slice(0, MAX_OPERATIONS_PER_HEAD);
    for (const operationId of operationIds) {
      const record = operationSubject(contextGraphId, operationId);
      if (record === undefined || this.awaited.has(`${metaGraph} ${record}`)) continue;
      const bytes = bytesOf(metaGraph, record);
      if (this.waitingBytes + bytes > MAX_WAITING_HEAD_BYTES) break;
      this.waitingBytes += bytes;
      this.awaited.set(`${metaGraph} ${record}`, { head, operationId });
      head.missing += 1;
    }
    if (head.missing > 0) this.waitingHeads += 1;
    else if (operationIds.length > 0) this.passedOverHeads += 1;
  }

  /** One record of the head, which others may follow in a later part. */
  private keep(head: WaitingHead, record: StatedRecord, rows: readonly Quad[]): void {
    const bytes = rows.reduce((total, row) => total + estimateQuadHeapBytes(row), 0);
    if (head.missing > 0 && this.waitingBytes + bytes > MAX_WAITING_HEAD_BYTES) {
      this.passedOverHeads += 1;
      return;
    }
    head.records.push(record);
    head.recordBytes += bytes;
    this.waitingBytes += bytes;
  }

  /** The head's share in its latest version, unless it has none that counts here. */
  private giveOut({ metaGraph, subject, records, recordBytes }: WaitingHead): MemberShareCandidate[] {
    this.waitingHeads -= 1;
    this.waitingBytes -= recordBytes;
    const version = records.map(({ terms }) => BigInt(terms.assertionVersion)).reduce((most, one) => (one > most ? one : most), 0n);
    const current = records.filter(({ terms }) => BigInt(terms.assertionVersion) === version);
    return current.length === 0 ? [] : [{ metaGraph, headSubject: subject, kaUal: current[0]!.terms.kaUal, version, records: current }];
  }
}

function bytesOf(metaGraph: string, subject: string): number {
  return HEAD_ENTRY_BYTES + metaGraph.length + subject.length;
}

function operationSubject(contextGraphId: string, shareOperationId: string): string | undefined {
  try {
    return workspaceOperationSubject(contextGraphId, shareOperationId);
  } catch {
    return undefined;
  }
}

function valuesOf(rows: readonly Quad[], name: string): string[] {
  return rows.filter((row) => row.predicate === `${DKG}${name}`).map((row) => stripMetadataLiteral(row.object).trim());
}

/** The terms of a share as its record has them, or nothing for a record that is none of a share in this graph. */
function readRecord(
  contextGraphId: string, subGraphName: string | undefined, shareOperationId: string, subject: string, rows: readonly Quad[],
): (StatedRecord & { readonly author: string }) | undefined {
  try {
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
      .flatMap(({ object }) => {
        const statement = readShareStatement(object);
        return statement ? [{ statement, terms: { ...terms, publicDigest: readStatedDigest(object) ?? publicDigest } }] : [];
      });
    return { terms, statements, author: agentAddress.toLowerCase(), snapshotRef: one('publicSnapshotRef') ?? publicDigest };
  } catch {
    return undefined;
  }
}
