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

import { setTimeout as delay } from 'node:timers/promises';
import { contextGraphMetaUri, contextGraphSharedMemoryMetaUri, type OperationContext } from '@origintrail-official/dkg-core';
import { isShareStatementOf, shareStatementAuthor, workspacePublicQuadsDigest, type ShareStatementTerms, type SharedMemoryApplyOutcome } from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { createMainThreadTimeSlice } from '../../main-thread-time-slice.js';
import { stripMetadataLiteral } from '../metadata-literal.js';
import type { SyncWorkAdmission } from '../work-admission.js';
import type { SyncPhase } from '../auth/request-build.js';
import { MemberSharePlace, type PutOffShare } from './member-share-places.js';
import type { MemberShareCandidate, MemberShareScope } from './member-share-walk.js';
import { isSyncResponderSessionInvalidError, type SyncPageFetchOptions, type SyncPageResult } from './page-fetch.js';

const DKG = 'http://dkg.io/ontology/';
/** Rows of the member's records that one call reads: enough for tens of thousands of shares. */
export const MEMBER_RECORD_MAX_ROWS = 1_000_000;
/** What the rows that are held at a time may take, but for the last page: some 4,000 shares. */
export const MEMBER_RECORD_PART_HEAP_BYTES = 32 * 1024 * 1024;
/** Shares looked up in the store with one question. */
const LOOK_UP_BATCH = 200;
/** Statements that don't hold cost a signature check each. After so many the other records count as unproven. */
export const MAX_FAILED_STATEMENTS = 1_000;
/** Contents that the member didn't give, or not as stated, before it is asked for no more. */
export const MAX_FAILED_CONTENTS = 5;

/** What the public triples of one share may take, which is far more than one message can carry. */
export const MEMBER_CONTENT_MAX_HEAP_BYTES = 256 * 1024 * 1024;
/** How long one share, and all of a call, are waited for while this node can't store them, and the pauses between two tries. */
export const MAX_WAIT_PER_SHARE_MS = 5_000;
export const MAX_WAIT_PER_CALL_MS = 30_000;
const FIRST_PAUSE_MS = 200;
const LONGEST_PAUSE_MS = 1_000;

export interface MemberProvenSharesInput {
  readonly ctx: OperationContext;
  readonly remotePeerId: string;
  readonly contextGraphId: string;
  /** The deployment this node's chain names; without it no statement holds. */
  readonly deploymentId: string | undefined;
  /**
   * The agents on this node's own list of the graph's members, as of now: none when no agent of this node is one, and nothing
   * while that can't be told. Asked again at the start of each part and before each share, since a call can take minutes.
   */
  readonly members: (startOfPart: boolean) => Promise<readonly string[] | undefined>;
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
  /** Ends the call, also while it waits. */
  readonly signal?: AbortSignal;
  /** Waits, but not longer than the signal lets it. */
  readonly pause?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  /** Where an earlier call for this peer and graph stopped. */
  readonly place?: MemberSharePlace;
  /** Overrides {@link MEMBER_RECORD_PART_HEAP_BYTES}. */
  readonly partHeapBytes?: number;
  /** Overrides {@link MEMBER_CONTENT_MAX_HEAP_BYTES}. */
  readonly contentHeapBytes?: number;
  /** Told of a failure on this node that ends the call. */
  readonly onStopped?: (cause: unknown) => void;
}

export interface MemberProvenSharesResult {
  /** Public triples of the shares that were taken. */
  readonly insertedTriples: number;
  readonly fetchedMetaTriples: number;
  readonly fetchedDataTriples: number;
  readonly takenShares: number;
  /** Shares of members that are not here and that no statement of their author proves, with those that the calls before this one met. */
  readonly withoutProof: number;
  /** Shares of the member that were not looked at, as far as its list has been read. */
  readonly notLookedAt: number;
  /** Whether every proven share of the member was looked at to its end. */
  readonly completed: boolean;
  /** Why the member's content of a proven share, or more of its records, could not be read, for the last time that was so. */
  readonly error?: string;
  /** Where the next call goes on, when this one stopped before the last record. */
  readonly place?: MemberSharePlace;
}

/** What one call does, over all parts that it reads. */
interface Tally {
  insertedTriples: number;
  fetchedDataTriples: number;
  takenShares: number;
  failedStatements: number;
  failedContents: number;
  error?: string;
  /** This node is no member any more. */
  over: boolean;
  /** The members could not be told, or this node is none: no share may be taken in this call any more. */
  unlisted: boolean;
  /** Milliseconds for which the call has waited to store shares. */
  waited: number;
}

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * Reads the records from where the last call stopped, or from the first, one part after the other. The shares of a part are
 * taken before the next part is asked for, so that they stay when that doesn't come. Rejects when nothing could be read.
 */
export async function takeMemberProvenShares(input: MemberProvenSharesInput): Promise<MemberProvenSharesResult> {
  const { contextGraphId } = input;
  const slice = createMainThreadTimeSlice({ sliceMs: 25, maxIterations: 64 });
  const scope: Omit<MemberShareScope, 'members'> = {
    contextGraphId, includeRootScope: input.includeRootScope,
    oldest: input.ttlMs > 0 ? (input.now ?? Date.now)() - input.ttlMs : -Infinity,
  };
  const partBytes = input.partHeapBytes ?? MEMBER_RECORD_PART_HEAP_BYTES;
  const tally: Tally = { insertedTriples: 0, fetchedDataTriples: 0, takenShares: 0, failedStatements: 0, failedContents: 0, over: false, unlisted: false, waited: 0 };
  let place = input.place ?? new MemberSharePlace();
  /** The time for records alone, as for those of an ordinary sync; that for contents doesn't count. */
  let timeLeft = Math.max(0, input.createDeadline() - Date.now());
  let [fetchedMetaTriples, parts, lost] = [0, 0, false];
  let goesOn = true;
  while (await takeWaiting(input, place, tally, slice) && !place.ended && goesOn && fetchedMetaTriples < MEMBER_RECORD_MAX_ROWS) {
    let members: ReadonlySet<string> | undefined;
    if (place.offset > 0) {
      // Before the part is fetched: the member's session moves on with it, so that a part that is given up would be missing.
      members = mayGoOn(input) ? await currentMembers(input, tally, true) : undefined;
      if (members === undefined) break;
    }
    let cut = false;
    const startedAt = Date.now();
    let part: SyncPageResult;
    try {
      part = await fetchOnce(input, 'meta', contextGraphSharedMemoryMetaUri(contextGraphId), Math.min(startedAt + timeLeft, input.createDeadline()), {
        forceFreshSession: place.offset === 0, requesterScope: 'member-shares', checkpointStore: place.checkpoints,
        maxAcceptedQuads: MEMBER_RECORD_MAX_ROWS, maxAcceptedHeapBytesEstimate: 2 * MEMBER_RECORD_PART_HEAP_BYTES,
        shouldStopAfterPage: ({ acceptedHeapBytesEstimate }) => (cut = acceptedHeapBytesEstimate >= partBytes),
      });
    } catch (cause) {
      // A second failure at one place is as good as a lost session: the peer may no longer have the rows as it listed them.
      lost = place.failed || isSyncResponderSessionInvalidError(cause);
      if (lost && parts === 0 && place.offset > 0) {
        place = new MemberSharePlace();
        lost = false;
        continue;
      }
      if (place.offset === 0 && tally.takenShares === 0) throw cause;
      place.failed = true;
      tally.error = messageOf(cause);
      break;
    }
    timeLeft -= Date.now() - startedAt;
    // The fetch starts at the first row when the session is over by this node's clock.
    if ((part.rawResumedFromOffset ?? 0) !== place.offset) place = new MemberSharePlace(place.checkpoints);
    parts += 1;
    fetchedMetaTriples += part.quads.length;
    members ??= await currentMembers(input, tally, true);
    if (members === undefined) break;
    [place.offset, place.ended, place.failed] = [part.nextOffset, part.completed, false];
    // What came before the time ran out is as good as the rest: each share is proven by itself.
    place.waiting = await place.walk.read(part.quads, part.completed, { ...scope, members }, slice);
    goesOn = cut && timeLeft > 0;
  }
  const over = await takePutOff(input, place, tally) && place.ended && place.waiting.length === 0;
  const { insertedTriples, fetchedDataTriples, takenShares, error } = tally;
  return {
    insertedTriples, fetchedMetaTriples, fetchedDataTriples, takenShares, withoutProof: place.withoutProof, notLookedAt: place.left,
    completed: over && !place.missed && place.putOff.length === 0, ...(error === undefined ? {} : { error }), ...(over || lost || tally.over || place.offset === 0 ? {} : { place }),
  };
}

/** The members in lower case. Nothing, and the reason in the tally, when no share may be taken now. */
async function currentMembers(input: MemberProvenSharesInput, tally: Tally, startOfPart: boolean): Promise<ReadonlySet<string> | undefined> {
  let members: readonly string[] | undefined;
  try {
    members = await input.members(startOfPart);
  } catch (cause) {
    input.onStopped?.(cause);
  }
  if (members !== undefined && members.length > 0) return new Set(members.map((member) => member.toLowerCase()));
  tally.unlisted = true;
  tally.over = members !== undefined;
  tally.error = members === undefined ? 'the members of the context graph can\'t be told now' : 'no agent of this node is a member of the context graph';
  return undefined;
}

/** Whether the call may do more: the node runs, and there is time. */
const mayGoOn = (input: MemberProvenSharesInput): boolean => input.signal?.aborted !== true && input.admit(input.createDeadline()).canAdmitWork();

/** Take what is proven of the shares that wait. False when it stops before the last one, which then waits for the next call. */
async function takeWaiting(input: MemberProvenSharesInput, place: MemberSharePlace, tally: Tally, slice: () => Promise<void> | undefined): Promise<boolean> {
  while (place.waiting.length > 0) {
    const open = await lookUp(input, place.waiting.slice(0, LOOK_UP_BATCH), tally);
    if (open === undefined) return false;
    const later = place.waiting.slice(LOOK_UP_BATCH);
    for (const [index, candidate] of open.entries()) {
      const proven = await provenRecord(input, candidate, tally, slice);
      if (proven === undefined) {
        place.withoutProof += 1;
        continue;
      }
      const end = await takeShare(input, place, tally, { candidate, ...proven, reason: '' });
      if (end === 'stop') {
        place.waiting = [...open.slice(index), ...later];
        return false;
      }
      if (end !== 'done') place.putOff.push(end);
    }
    place.waiting = later;
  }
  return true;
}

/** Go once more over the shares that could not be stored. What still can't stays put off. False when it stops before the last one. */
async function takePutOff(input: MemberProvenSharesInput, place: MemberSharePlace, tally: Tally): Promise<boolean> {
  const again = place.putOff;
  if (again.length === 0) return true;
  if (tally.unlisted || !mayGoOn(input)) return false;
  const found = await lookUp(input, again.map(({ candidate }) => candidate), tally);
  if (found === undefined) return false;
  const open = new Set(found);
  place.putOff = [];
  for (const [index, share] of again.entries()) {
    if (!open.has(share.candidate)) continue;
    const end = await takeShare(input, place, tally, share);
    if (end === 'stop') {
      place.putOff.unshift(...again.slice(index));
      return false;
    }
    if (end !== 'done') place.putOff.push(end);
  }
  return true;
}

/**
 * Take one proven share. While this node can't store it, it is tried again for a short time: as long as the catalog holds the
 * scope, and once for any other reason, since that may last. The answer is the share when it is put off, and `stop` when the call
 * may do no more.
 */
async function takeShare(input: MemberProvenSharesInput, place: MemberSharePlace, tally: Tally, share: PutOffShare): Promise<'done' | 'stop' | PutOffShare> {
  if (tally.failedContents >= MAX_FAILED_CONTENTS || !mayGoOn(input)) return 'stop';
  let content: readonly Quad[];
  try {
    content = await fetchContent(input, share.terms, share.snapshotRef);
  } catch (cause) {
    tally.error = messageOf(cause);
    // The call's time is over, which may not be the member's fault. A later call asks once more, after the other shares.
    if (!mayGoOn(input) && !share.cut) return { ...share, cut: true };
    tally.failedContents += 1;
    place.missed = true;
    return 'done';
  }
  tally.fetchedDataTriples += content.length;
  let { reason } = share;
  for (let [waited, pause] = [0, FIRST_PAUSE_MS]; ; pause = Math.min(2 * pause, LONGEST_PAUSE_MS)) {
    const members = await currentMembers(input, tally, false);
    if (members === undefined) return 'stop';
    if (!members.has(shareStatementAuthor(share.terms))) return 'done';
    const outcome = await input.apply(share.terms, share.statement, content);
    if (outcome.applied) {
      tally.takenShares += 1;
      tally.insertedTriples += content.length;
      return 'done';
    }
    if (!outcome.retryable) return 'done';
    const lasts = outcome.fenced !== true && outcome.reason === reason;
    ({ reason } = outcome);
    const wait = Math.min(pause, MAX_WAIT_PER_SHARE_MS - waited, MAX_WAIT_PER_CALL_MS - tally.waited);
    if (lasts || wait <= 0) return { ...share, reason };
    waited += wait;
    tally.waited += wait;
    await (input.pause ?? pauseFor)(input.admit(input.createDeadline()).capTimeout(wait), input.signal);
    if (!mayGoOn(input)) return 'stop';
  }
}

/** Ends at once when the signal does. */
export async function pauseFor(ms: number, signal: AbortSignal | undefined): Promise<void> {
  await delay(ms, undefined, { signal }).catch(() => {});
}

/** The first of the share's records that its author states. */
async function provenRecord(input: MemberProvenSharesInput, candidate: MemberShareCandidate, tally: Tally, slice: () => Promise<void> | undefined) {
  for (const { terms, statements, snapshotRef } of candidate.records) {
    for (const statement of statements) {
      if (tally.failedStatements >= MAX_FAILED_STATEMENTS) return undefined;
      const holds = isShareStatementOf(input.deploymentId, terms, statement);
      await slice();
      if (holds) return { terms, statement, snapshotRef };
      tally.failedStatements += 1;
    }
  }
  return undefined;
}

/** One fetch, whose cursor stays with the caller. */
async function fetchOnce(
  input: MemberProvenSharesInput, phase: 'meta' | 'snapshot', graphUri: string, deadline: number, options: SyncPageFetchOptions,
): Promise<SyncPageResult> {
  const result = await input.fetchSyncPages(input.ctx, input.remotePeerId, input.contextGraphId, true, phase, graphUri, deadline, {
    ...options, recovery: true, workAdmission: input.admit(deadline),
  });
  input.deleteCheckpoint(result.checkpointKey);
  return result;
}

/** The public triples that the author states. Throws when the member gives others, or not all of them. */
async function fetchContent(input: MemberProvenSharesInput, terms: ShareStatementTerms, snapshotRef: string): Promise<readonly Quad[]> {
  if (terms.publicTripleCount === 0) return [];
  const result = await fetchOnce(input, 'snapshot', '', input.createDeadline(), {
    snapshotRef, maxAcceptedQuads: terms.publicTripleCount, maxAcceptedHeapBytesEstimate: input.contentHeapBytes ?? MEMBER_CONTENT_MAX_HEAP_BYTES,
  });
  const quads = result.quads.map((quad) => ({ ...quad, graph: '' }));
  if (!result.completed || quads.length !== terms.publicTripleCount || workspacePublicQuadsDigest(quads) !== terms.publicDigest) {
    throw new Error(`the peer did not give the content of ${terms.kaUal} version ${terms.assertionVersion}`);
  }
  return quads;
}

/** A stored version; 0 for a row that has none. */
function versionOf(object: string | undefined): bigint {
  const value = stripMetadataLiteral(object ?? '');
  return /^\d+$/u.test(value) ? BigInt(value) : 0n;
}

/** {@link notHeldYet}, or nothing, and the reason in the tally, when the store doesn't answer. */
async function lookUp(input: MemberProvenSharesInput, candidates: readonly MemberShareCandidate[], tally: Tally): Promise<MemberShareCandidate[] | undefined> {
  try {
    return await notHeldYet(input, candidates);
  } catch (cause) {
    input.onStopped?.(cause);
    tally.error = 'this node can\'t tell now which of the shares are here';
    return undefined;
  }
}

/** Leaves out each share that is here, itself or in a later version, and each version that is published here. */
async function notHeldYet(input: MemberProvenSharesInput, candidates: readonly MemberShareCandidate[]): Promise<MemberShareCandidate[]> {
  const rowsOf = async (query: string): Promise<Record<string, string>[]> => {
    const result = await input.store.query(query, { source: 'agent.memberProvenShares.held' });
    return result.type === 'bindings' ? result.bindings : [];
  };
  const open: MemberShareCandidate[] = [];
  const byGraph = new Map<string, MemberShareCandidate[]>();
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
