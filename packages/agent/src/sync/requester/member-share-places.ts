// SPDX-License-Identifier: Apache-2.0

/** Where this node stopped in the records of its members' nodes, so that the next call for a peer and graph goes on there. */

import { MemorySyncCheckpointStore } from '../checkpoint/state.js';
import { DURABLE_DATA_SYNC_SESSION_TTL_MS } from '../durable-session.js';
import type { ShareStatementTerms } from '@origintrail-official/dkg-publisher';
import { MemberShareWalk, type MemberShareCandidate } from './member-share-walk.js';

/** A share whose author states it, and that this node could not store at the time, or whose content it could not read in time. */
export interface PutOffShare {
  readonly candidate: MemberShareCandidate;
  readonly terms: ShareStatementTerms;
  readonly statement: Uint8Array;
  readonly snapshotRef: string;
  /** Why, in the words of the last answer. */
  readonly reason: string;
  /** Whether a call's time ended while its content was read. That puts it off only once. */
  readonly cut?: true;
}

/** One walk over a member's records, which may take several calls. */
export class MemberSharePlace {
  readonly walk = new MemberShareWalk();
  /** Rows that have been read. */
  offset = 0;
  /** Whether the last row has been read. */
  ended = false;
  /** Whether the last fetch from this place failed. */
  failed = false;
  /** Shares whose records have been read, and which have not been looked at. */
  waiting: MemberShareCandidate[] = [];
  /** Shares that this node could not store yet. They are tried once more after the last share of a call. */
  putOff: PutOffShare[] = [];
  /** Shares of members that are not here and that no statement of their author proves. */
  withoutProof = 0;
  /** Whether a proven share could not be taken. */
  missed = false;

  /** `checkpoints`: the member's session, in which alone the row numbers hold. */
  constructor(readonly checkpoints = new MemorySyncCheckpointStore()) {}

  /** Shares of the member that have not been looked at, as far as its list has been read. */
  get left(): number {
    return this.walk.left + this.waiting.length;
  }
}

/** A place takes some 20 MiB for a graph with tens of thousands of shares. */
export const MAX_KEPT_PLACES = 4;

/** Keeps the places for as long as a member keeps its session. */
export class MemberSharePlaces {
  private readonly kept = new Map<string, { readonly place: MemberSharePlace; readonly timer: NodeJS.Timeout }>();

  get size(): number {
    return this.kept.size;
  }

  /** The place for this peer and graph, which the caller keeps again when it stops before the end. */
  take(key: string): MemberSharePlace | undefined {
    const entry = this.kept.get(key);
    if (entry === undefined) return undefined;
    clearTimeout(entry.timer);
    this.kept.delete(key);
    return entry.place;
  }

  keep(key: string, place: MemberSharePlace): void {
    this.take(key);
    if (this.kept.size >= MAX_KEPT_PLACES) this.take(this.kept.keys().next().value!);
    const timer = setTimeout(() => this.kept.delete(key), DURABLE_DATA_SYNC_SESSION_TTL_MS);
    timer.unref();
    this.kept.set(key, { place, timer });
  }
}
