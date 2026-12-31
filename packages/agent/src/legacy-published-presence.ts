// SPDX-License-Identifier: Apache-2.0
import { isSafeIri } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import {
  legacyRoute, memberReader, SKOLEM, type Asset, type MemberCheck,
  type PrivateSnapshot, type ReadSnapshot, type Status,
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

function published(status: 'present' | 'missing', graphs: readonly string[], namespaceEstablished: boolean): Presence {
  // Only an established namespace can identify the share to consume.
  if (status === 'missing') return { status, oldShare: { mode: namespaceEstablished ? 'recover' : 'skip' } };
  return { status, oldShare: namespaceEstablished ? { mode: 'compare', publishedGraphs: graphs } : { mode: 'skip' } };
}

/** A marker alone cannot settle an older asset. Check all linked subjects
 * and revalidate the routing evidence in the snapshot that decides it. */
export async function legacyPublishedPresence(store: TripleStore, asset: Asset): Promise<Presence> {
  let step = 'legacy route';
  try {
    const next = await legacyRoute(store, asset);
    if (next.status === 'unknown') return next;
    if (next.status === 'unmarked') return { status: 'unmarked', oldShare: { mode: 'recover' } };
    if (next.status !== 'check-public' && next.status !== 'check-members') {
      return published(next.status, next.replicas, next.namespaceEstablished);
    }
    step = 'published subjects';
    const { replicas, namespaceEstablished } = next.route;
    const reader = memberReader(store, next.route, asset.ual);
    const decision = next.status === 'check-public' ? await reader.readPublic() : next;
    if (decision.status === 'unknown') return decision;
    if (decision.status !== 'check-members') return published(decision.status, replicas, namespaceEstablished);
    step = 'member snapshot';
    const status = await verifyMemberSnapshot(reader.readSnapshot, decision.requirement, asset.merkleRoot);
    if (status === 'unknown') return { status, reason: 'inconclusive member snapshot or anchor' };
    return published(status, replicas, namespaceEstablished);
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
  readSnapshot: ReadSnapshot, requirement: MemberCheck, expected?: Uint8Array,
): Promise<Status> {
  const verify = (snapshot: PrivateSnapshot) => verifyPrivateMembers(snapshot, requirement, expected);
  const direct = await readSnapshot(requirement, 'roots');
  if (direct.kind !== 'complete') return direct.kind;
  const status = verify(direct);
  if (status !== 'mismatch') return status;
  if (!direct.quads.length) return 'missing';
  const children = new Set<string>();
  let bytes = 0;
  let current = direct;
  // Bound both work and query size. Follow only the asset's own links,
  // accumulating the exact subjects so each read can verify the whole copy.
  for (let pass = 0; pass < MAX_LINKED_READS; pass++) {
    const before = children.size;
    for (const { object } of current.quads) {
      const boundary = object.lastIndexOf(SKOLEM);
      if (boundary < 0 || children.has(object) || !current.members.has(object.slice(0, boundary)) || !isSafeIri(object)) continue;
      bytes += Buffer.byteLength(object) + 3;
      if (bytes > MAX_CHILD_HINT_BYTES) break;
      children.add(object);
    }
    if (children.size === before || bytes > MAX_CHILD_HINT_BYTES) break;
    const linked = await readSnapshot(requirement, children);
    if (linked.kind !== 'complete') return linked.kind;
    const linkedStatus = verify(linked);
    if (linkedStatus !== 'mismatch') return linkedStatus;
    current = linked;
  }
  // Older layouts can include disconnected or deeper skolem subjects.
  const full = await readSnapshot(requirement, 'descendants');
  if (full.kind !== 'complete') return full.kind;
  const result = verify(full);
  return result === 'mismatch' ? 'missing' : result;
}

// Missing evidence cannot be repaired by fetching more child statements.
// Only a candidate payload mismatch warrants a wider read.
function verifyPrivateMembers(snapshot: PrivateSnapshot, requirement: MemberCheck, expected?: Uint8Array): Status | 'mismatch' {
  const { tokenLayout, members, paired, privateRoots, anchors } = snapshot;
  if (!members.size || (requirement.hasPrivate && !privateRoots.size)) return 'missing';
  if (!expected && snapshot.invalidAnchor) return 'unknown';
  if (!expected && !privateRoots.size && !anchors.size) return 'missing';
  if (!expected && anchors.size !== 1) return 'unknown';
  // Local classification has only the recorded anchor. Reconciliation
  // supplies the actual chain root and cannot settle on an older version.
  const wanted = expected ? ethers.hexlify(expected) : [...anchors][0];
  if (!wanted) return 'unknown';
  const commitments = [...privateRoots].map(root => ethers.getBytes(root));
  for (const { rows, root } of replicaCandidates(snapshot)) {
    const held = new Set(rows.map(row => row.subject));
    const absent = [...members].filter(subject => !held.has(subject));
    if (tokenLayout || paired.size ? absent.some(subject => !paired.has(subject)) : absent.length > privateRoots.size) continue;
    if ((root ?? ethers.hexlify(computeFlatKCRootV10(rows, commitments))) === wanted) return 'present';
  }
  return 'mismatch';
}

const MAX_NEIGHBOR_EXCLUSIONS = 4;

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
  if (combined.size) yield { rows: [...combined.values()] };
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
    if (shared.length > 1 && shared.length <= MAX_NEIGHBOR_EXCLUSIONS) {
      const all = [...combined.values()];
      for (const neighbor of shared) {
        yield { rows: all.filter(row => row !== neighbor) };
      }
    }
  }
}
