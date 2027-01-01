// SPDX-License-Identifier: Apache-2.0
import { isSafeIri } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import {
  readLegacyPublication, SKOLEM, type Asset, type MemberRead, type ShareEligibility, type ChildScope, type PrivateSnapshot, type Status,
} from './legacy-publication-store.js';

type Skip = { mode: 'skip' };
type Recover = { mode: 'recover' };
type Compare = { mode: 'compare'; publishedGraphs: readonly string[] };
export type OldSharePolicy = Skip | Recover | Compare;
export type Presence =
  | { status: 'unknown'; reason: string }
  | { status: 'unmarked'; oldShare: Recover }
  | { status: 'missing'; oldShare: Skip | Recover }
  | { status: 'present'; oldShare: Skip | Compare };

function published(status: 'present' | 'missing', share: ShareEligibility): Presence {
  if (share.mode === 'skip') return { status, oldShare: share };
  if (status === 'missing') return { status, oldShare: { mode: 'recover' } };
  return { status, oldShare: { mode: 'compare', publishedGraphs: share.replicas } };
}

/** A marker alone cannot settle an older asset. Check all linked subjects
 * and revalidate the routing evidence in the snapshot that decides it. */
export async function legacyPublishedPresence(store: TripleStore, asset: Asset): Promise<Presence> {
  let step = 'legacy publication';
  try {
    const next = await readLegacyPublication(store, asset);
    if (next.status === 'unknown') return next;
    if (next.status === 'unmarked') return { status: 'unmarked', oldShare: { mode: 'recover' } };
    if (next.status !== 'check-members') return published(next.status, next.share);
    step = 'member snapshot';
    const status = await verifyMemberSnapshot(next, asset.merkleRoot);
    if (status === 'unknown') return { status, reason: 'inconclusive member snapshot or anchor' };
    return published(status, next.share);
  } catch (error) {
    return { status: 'unknown', reason: `${step}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

const MAX_CHILD_HINT_BYTES = 16_384;
const MAX_LINKED_READS = 4;

// A root-only match already proves the requested payload. Only pay for
// descendants on a mismatch. Hints never supply evidence: every retry
// re-reads the marker, namespace, links, payload and anchors together.
async function verifyMemberSnapshot(
  { readSnapshot, requireCommitment }: MemberRead, expected?: Uint8Array,
): Promise<Status> {
  let scope: ChildScope = 'roots';
  const hints = { children: new Set<string>(), bytes: 0 };
  for (let pass = 0; ; pass++) {
    const snapshot = await readSnapshot(scope);
    if (snapshot.kind !== 'complete') return snapshot.kind;
    const status = verifyPrivateMembers(snapshot, requireCommitment, expected);
    if (status !== 'mismatch') return status;
    // A stale local anchor cannot rule out an intact newer version. Let
    // the ordinal walker check viable candidates against the actual root.
    if (scope === 'descendants' || (scope === 'roots' && !snapshot.quads.length)) {
      return expected ? 'missing' : 'unknown';
    }
    // Disconnected or deeper skolem subjects require one final broad read.
    scope = pass < MAX_LINKED_READS && extendHints(snapshot, hints) ? hints.children : 'descendants';
  }
}

function extendHints(snapshot: PrivateSnapshot, hints: { children: Set<string>; bytes: number }): boolean {
  const { children } = hints;
  const before = children.size;
  for (const { object } of snapshot.quads) {
    const boundary = object.lastIndexOf(SKOLEM);
    if (boundary < 0 || children.has(object) || !snapshot.members.has(object.slice(0, boundary)) || !isSafeIri(object)) continue;
    hints.bytes += Buffer.byteLength(object) + 3;
    if (hints.bytes > MAX_CHILD_HINT_BYTES) return false;
    children.add(object);
  }
  return children.size > before;
}

// Missing evidence cannot be repaired by fetching more child statements.
// Only a candidate payload mismatch warrants a wider read.
function verifyPrivateMembers(snapshot: PrivateSnapshot, requireCommitment: boolean, expected?: Uint8Array): Status | 'mismatch' {
  const { tokenLayout, members, paired, privateRoots, anchors } = snapshot;
  if (!members.size || (requireCommitment && !privateRoots.size)) return 'missing';
  if (!expected && snapshot.invalidAnchor) return 'unknown';
  if (!expected && !privateRoots.size && !anchors.size) {
    // A public collision needs the chain root to identify its rows. Only
    // request a peer copy immediately when a required subject has no data.
    const held = new Set(snapshot.quads.map(row => row.subject));
    return [...members].every(subject => held.has(subject)) ? 'unknown' : 'missing';
  }
  if (!expected && anchors.size !== 1) return 'unknown';
  // Local classification has only the recorded anchor. Reconciliation
  // supplies the actual chain root and cannot settle on an older version.
  const wanted = expected ? ethers.hexlify(expected) : [...anchors][0];
  if (!wanted) return 'unknown';
  const commitments = [...privateRoots].map(root => ethers.getBytes(root));
  let viable = false;
  for (const { rows, root } of replicaCandidates(snapshot)) {
    const held = new Set(rows.map(row => row.subject));
    const absent = [...members].filter(subject => !held.has(subject));
    if (tokenLayout || paired.size ? absent.some(subject => !paired.has(subject)) : absent.length > privateRoots.size) continue;
    viable = true;
    if ((root ?? ethers.hexlify(computeFlatKCRootV10(rows, commitments))) === wanted) return 'present';
  }
  return viable ? 'mismatch' : 'missing';
}

// Keep the original four checks for large snapshots. For small copies,
// budget the additional work by payload size instead of the number of
// owners. Include a fixed cost per member, commitment and statement so
// even a graph consisting of very short terms cannot cause quadratic work.
const EXTRA_EXCLUSION_BUDGET = 256 * 1024;
function canCheckExclusions(shared: number, rows: readonly Quad[], memberCount: number, commitments: number): boolean {
  if (shared <= 4) return true;
  let bytes = (rows.length + memberCount + commitments) * 64;
  for (const row of rows) {
    bytes += Buffer.byteLength(row.subject) + Buffer.byteLength(row.predicate) + Buffer.byteLength(row.object);
    if (bytes * shared > EXTRA_EXCLUSION_BUDGET) return false;
  }
  return true;
}

/** Candidate rows only. Membership and root checks are identical for every copy. */
function* replicaCandidates({ quads, privateRoots, members, neighbors }: PrivateSnapshot):
  Generator<{ rows: Quad[]; root?: string }> {
  if (privateRoots.size) yield { rows: [] };
  const copies = new Map<string, Quad[]>();
  const combined = new Map<string, Quad>();
  for (const quad of quads) {
    const group = copies.get(quad.graph) ?? [];
    group.push(quad);
    copies.set(quad.graph, group);
    combined.set(JSON.stringify([quad.subject, quad.predicate, quad.object]), quad);
  }
  if (copies.size > 1) {
    for (const rows of copies.values()) yield { rows };
  }
  // Older replicas may each hold just part of the collection.
  const all = [...combined.values()];
  if (all.length) yield { rows: all };
  // A context replica may still contain the prior value of a predicate.
  // Try one extra value at a time only within the existing work budget.
  // Every candidate must still reproduce the supplied root exactly.
  if (!privateRoots.size && !neighbors.size && all.length > members.size &&
      canCheckExclusions(all.length, all, members.size, 0)) {
    const values = new Map<string, number>();
    const key = (row: Quad) => JSON.stringify([row.subject, row.predicate]);
    for (const row of all) values.set(key(row), (values.get(key(row)) ?? 0) + 1);
    for (const row of all) if (values.get(key(row))! > 1) yield { rows: all.filter(other => other !== row) };
  }
  // In a shared replica, independently anchored single-statement publications
  // can be separated in a linear pass. Never search arbitrary row subsets or
  // accept the remainder without checking the requested publication's root.
  // A neighbor's public hash can identify its own row even when the
  // target is mixed. Never reuse that hash for a private commitment.
  const singlePublic = !privateRoots.size && members.size === 1;
  if (combined.size > 1 && (neighbors.size || singlePublic)) {
    const remaining: Quad[] = [], shared: Quad[] = [];
    for (const quad of combined.values()) {
      const owner = ethers.hexlify(computeFlatKCRootV10([quad], []));
      if (singlePublic) yield { rows: [quad], root: owner };
      if (neighbors.has(owner)) shared.push(quad);
      else remaining.push(quad);
    }
    if (shared.length) yield { rows: remaining };
    // A statement can be owned by both assets. For a small number of
    // independently identified neighbors, exclude one neighbor at a time,
    // keeping any other shared statements. Cap extra full-copy checks.
    if (shared.length > 1) {
      if (!canCheckExclusions(shared.length, all, members.size, privateRoots.size)) return;
      for (const neighbor of shared) {
        yield { rows: all.filter(row => row !== neighbor) };
      }
    }
  }
}
