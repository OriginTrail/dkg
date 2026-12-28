import { createHash } from 'node:crypto';

interface CandidateOrderContext {
  /** Already capped curator membership, in the current uncredited rotation. */
  readonly candidatePeerIds: readonly string[];
  readonly preferredPeerId?: string;
  /** Of a private graph: the peers that have its assets, the best one first. */
  readonly holderPeerIds?: readonly string[];
  readonly streamPeerIds?: ReadonlySet<string>;
  readonly lastAttemptedPeerId?: string;
  readonly hasSetback: (peerId: string) => boolean;
  readonly isHeldOff: (peerId: string) => boolean;
  /** This node. Nodes that leave a busy stream peer go on to different ones. */
  readonly localPeerId?: string;
}

/** Classify once, then retain rotation/preference order inside fixed transport tiers. */
export function orderVmRecoveryCandidates(context: CandidateOrderContext): {
  order: string[];
  heldOffPeerIds: ReadonlySet<string>;
} {
  // Preference reorders existing membership; it never admits a hinted outsider.
  const preferred = context.preferredPeerId;
  const holders = context.holderPeerIds ?? [];
  const candidates = context.candidatePeerIds.map((peerId, index) => ({
    peerId, index,
    preferred: peerId === preferred ? holders.length + 1
      : holders.includes(peerId) ? holders.length - holders.indexOf(peerId) : 0,
    stream: context.streamPeerIds?.has(peerId) === true,
    setback: context.hasSetback(peerId),
    heldOff: context.isHeldOff(peerId),
  }));
  const afterSetback = candidates.some((candidate) =>
    candidate.peerId === context.lastAttemptedPeerId && candidate.setback);
  const tier = (candidate: typeof candidates[number]): number => afterSetback
    ? candidate.setback ? 2 : candidate.stream ? 0 : 1
    : candidate.stream ? candidate.setback ? 1 : 0 : 2;
  const spread = context.localPeerId !== undefined
    && candidates.some((candidate) => candidate.stream && (candidate.setback || candidate.heldOff));
  const share = new Map(candidates.map(({ peerId, stream, setback }) => [peerId, spread && stream && !setback
    ? createHash('sha256').update(`${context.localPeerId}\0${peerId}`).digest().readUInt32BE() : 0]));
  candidates.sort((a, b) => tier(a) - tier(b) || Number(b.preferred) - Number(a.preferred)
    || share.get(a.peerId)! - share.get(b.peerId)! || a.index - b.index);
  return {
    order: candidates.map((candidate) => candidate.peerId),
    heldOffPeerIds: new Set(candidates.filter((candidate) => candidate.heldOff)
      .map((candidate) => candidate.peerId)),
  };
}
