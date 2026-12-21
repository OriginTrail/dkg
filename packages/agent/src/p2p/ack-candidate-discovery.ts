import { resolveWithinAbort, PROTOCOL_STORAGE_ACK, STORAGE_ACK_PROTOCOLS, isStorageACKProtocol, type StorageACKProtocol } from '@origintrail-official/dkg-core';
import { PeerCapabilityRegistry, type PeerCapabilityRound } from './peer-capability.js';
import {
  selectCanonicalACKCandidateUniverse,
  selectCanonicalACKCandidatePeersWithDiagnostics,
  type ACKCanonicalCandidatePeerSelectionInput,
  type ACKCanonicalCandidatePeerSelectionResult,
  type ACKTableCandidateRanking,
} from '@origintrail-official/dkg-publisher';

export interface LocalACKCandidate {
  peerId: string;
  available: boolean;
}

interface ACKCapabilitySnapshot {
  corePeerIds: ReadonlySet<string>;
  supportByProtocol: ReadonlyMap<StorageACKProtocol, ReadonlySet<string>>;
}

/** ACK policy is a projection of generic protocol evidence, not registry state. */
function snapshotACK(round: PeerCapabilityRound): ACKCapabilitySnapshot {
  const corePeerIds = round.snapshotCorePeerIds();
  return {
    corePeerIds,
    supportByProtocol: new Map(STORAGE_ACK_PROTOCOLS.map(([protocol]) => [
      protocol,
      protocol === PROTOCOL_STORAGE_ACK
        ? corePeerIds
        : new Set([...round.snapshotProtocolPeers(protocol)].filter((peerId) => corePeerIds.has(peerId))),
    ])),
  };
}

export interface ACKRoundPorts {
  signal?: AbortSignal;
  connectedPeers: readonly string[];
  ackCandidatePeerIds?: readonly string[];
  preferredACKPeerIds?: readonly string[];
  requiredACKs: number;
  protocol: StorageACKProtocol;
  localCandidate: LocalACKCandidate;
  verifiedSameNetworkPeerIds(): ReadonlySet<string> | undefined;
  getPeerProtocols(peerId: string): Promise<string[]>;
  preflight(peerIds: string[]): Promise<void>;
  isAcceptedPeer(peerId: string): boolean;
  probeProtocol?(peerId: string, protocol: string): Promise<'supported' | 'unsupported' | 'unavailable'>;
  /** Sharding-table ranking; its members are all probed, with no cap and no early stop. */
  table?: ACKTableCandidateRanking;
}

function rotated<T>(items: readonly T[], cursor: number): T[] {
  if (items.length === 0) return [];
  const offset = cursor % items.length;
  return [...items.slice(offset), ...items.slice(0, offset)];
}

interface ACKRoundCandidatePlan {
  readonly raw: readonly string[];
  readonly confirmed: readonly string[];
  readonly unconfirmed: readonly string[];
  readonly admitted: readonly string[];
  readonly localAvailable: boolean;
}

/** One round universe, partitioned from a single capability snapshot. */
function planRoundCandidates(input: {
  raw: readonly string[];
  snapshot: ACKCapabilitySnapshot;
  protocol: StorageACKProtocol;
  accepted: ReadonlySet<string>;
  localAvailable: boolean;
}): ACKRoundCandidatePlan {
  const supported = input.snapshot.supportByProtocol.get(input.protocol) ?? new Set<string>();
  return {
    raw: input.raw,
    confirmed: input.raw.filter((peerId) => input.snapshot.corePeerIds.has(peerId)),
    unconfirmed: input.raw.filter((peerId) => !supported.has(peerId)),
    admitted: input.raw.filter((peerId) => supported.has(peerId) && input.accepted.has(peerId)),
    localAvailable: input.localAvailable,
  };
}

/** Rotate preferred and other probes while reserving slots for other peers. */
function scheduleProbeWindow(input: {
  unconfirmed: readonly string[];
  preferred: ReadonlySet<string>;
  protocol: StorageACKProtocol;
  preferredCursor: number;
  otherCursor: number;
}): string[] {
  const preferred = input.unconfirmed.filter((peerId) => input.preferred.has(peerId));
  const other = input.unconfirmed.filter((peerId) => !input.preferred.has(peerId));
  // A non-base probe may need a second core-role negotiation: 16 peers keep
  // the total at 32 protocol probes. Base rounds may probe 32 peers.
  const peerLimit = input.protocol === PROTOCOL_STORAGE_ACK ? 32 : 16;
  const preferredBudget = other.length > 0 && preferred.length >= peerLimit
    ? peerLimit - Math.min(8, other.length) : peerLimit;
  return [
    ...rotated(preferred, input.preferredCursor).slice(0, preferredBudget),
    ...rotated(other, input.otherCursor).slice(0, peerLimit - Math.min(preferred.length, preferredBudget)),
  ];
}

/** Bounded ACK discovery and final candidate planning for publish rounds. */
export class ACKCandidateDiscoveryCoordinator {
  private memberProbeCursor = 0;
  private preferredProbeCursor = 0;
  private otherProbeCursor = 0;

  constructor(private readonly registry: PeerCapabilityRegistry) {}

  selectCandidates(
    input: Omit<ACKCanonicalCandidatePeerSelectionInput, 'capability' | 'selfPeerId' | 'localCandidate'>,
    localCandidate: LocalACKCandidate,
    snapshot: ACKCapabilitySnapshot = snapshotACK(this.registry.beginRound()),
  ): ACKCanonicalCandidatePeerSelectionResult {
    const requestedProtocolPeers = input.protocol && input.protocol !== PROTOCOL_STORAGE_ACK
      ? snapshot.supportByProtocol.get(input.protocol)
      : undefined;
    return selectCanonicalACKCandidatePeersWithDiagnostics({
      ...input,
      localCandidate,
      capability: { mode: 'require', corePeers: snapshot.corePeerIds, requestedProtocolPeers },
    });
  }

  async resolveRound(ports: ACKRoundPorts): Promise<ACKCanonicalCandidatePeerSelectionResult> {
    if (!isStorageACKProtocol(ports.protocol)) throw new Error(`Unsupported ACK protocol: ${ports.protocol}`);
    const requestedProtocol = ports.protocol;
    const { signal } = ports;
    await resolveWithinAbort(() => Promise.all(ports.connectedPeers.map(async (peerId) => {
      const generation = this.registry.generation(peerId);
      const protocols = await ports.getPeerProtocols(peerId);
      if (!signal?.aborted) this.registry.observeIfGeneration(peerId, { source: 'identify-snapshot', protocols }, generation);
    })), signal);
    // Keep preflight and final selection on this round's snapshot even if
    // peer:update changes the registry while the round is in progress.
    const round = this.registry.beginRound();
    const raw = Object.freeze(selectCanonicalACKCandidateUniverse({
      connectedPeers: ports.connectedPeers,
      ackCandidatePeerIds: ports.ackCandidatePeerIds,
      selfPeerId: ports.localCandidate.peerId,
    }));
    const plan = (): ACKRoundCandidatePlan => planRoundCandidates({
      raw,
      snapshot: snapshotACK(round),
      protocol: requestedProtocol,
      accepted: new Set(raw.filter((peerId) => ports.isAcceptedPeer(peerId))),
      localAvailable: ports.localCandidate.available,
    });
    await resolveWithinAbort(() => ports.preflight([...plan().confirmed]), signal);

    // One spare beyond bare quorum lets the collector survive one candidate
    // decline or timeout without another discovery round.
    const target = ports.requiredACKs + 1;
    if (ports.probeProtocol && !signal?.aborted) {
      const probeBatch = async (batch: readonly string[]): Promise<void> => {
        // ACK preflight may bypass an automatic admission retry cooldown.
        // Without it, the router gate rejects an unknown peer before the
        // capability negotiation can discover a late StorageACK handler.
        await ports.preflight([...batch]);
        if (signal?.aborted) return;
        const discovered = (await Promise.all(batch.map(async (peerId) => {
          if (await ports.probeProtocol!(peerId, requestedProtocol) !== 'supported' || signal?.aborted) return null;
          if (!round.supports(peerId, PROTOCOL_STORAGE_ACK)) {
            if (requestedProtocol !== PROTOCOL_STORAGE_ACK &&
                await ports.probeProtocol!(peerId, PROTOCOL_STORAGE_ACK) !== 'supported') return null;
            if (signal?.aborted) return null;
            round.observe(peerId, { source: 'negotiation', protocol: PROTOCOL_STORAGE_ACK });
          }
          round.observe(peerId, { source: 'negotiation', protocol: requestedProtocol });
          return peerId;
        }))).filter((peerId): peerId is string => peerId !== null);
        if (discovered.length > 0 && !signal?.aborted) await ports.preflight(discovered);
      };
      // Table members are the Cores this round exists to reach: probe them all.
      const members = ports.table?.members;
      // Continue past slow peers next time, even if this batch never settles.
      const unconfirmedMembers = members
        ? rotated(plan().unconfirmed.filter((peerId) => members.has(peerId)), this.memberProbeCursor) : [];
      for (let offset = 0; offset < unconfirmedMembers.length && !signal?.aborted; offset += 4) {
        const batch = unconfirmedMembers.slice(offset, offset + 4);
        this.memberProbeCursor += batch.length;
        await resolveWithinAbort(() => probeBatch(batch), signal);
      }
      const preferredIds = new Set(ports.preferredACKPeerIds ?? []);
      const chosen = scheduleProbeWindow({
        unconfirmed: plan().unconfirmed.filter((peerId) => !members?.has(peerId)),
        preferred: preferredIds,
        protocol: requestedProtocol,
        preferredCursor: this.preferredProbeCursor,
        otherCursor: this.otherProbeCursor,
      });
      for (let offset = 0; offset < chosen.length && !signal?.aborted; offset += 4) {
        const batch = chosen.slice(offset, offset + 4);
        await resolveWithinAbort(() => probeBatch(batch), signal);
        this.preferredProbeCursor += batch.filter((peerId) => preferredIds.has(peerId)).length;
        this.otherProbeCursor += batch.filter((peerId) => !preferredIds.has(peerId)).length;
        // Always sample at least one batch, even when advertised peers meet
        // target: advertisements do not prove valid independent ACK signers.
        const current = plan();
        if (current.admitted.length + Number(current.localAvailable) >= target) break;
      }
    }
    return this.selectCandidates({
      connectedPeers: ports.connectedPeers,
      ackCandidatePeerIds: ports.ackCandidatePeerIds,
      preferredACKPeerIds: ports.preferredACKPeerIds,
      verifiedSameNetworkPeerIds: ports.verifiedSameNetworkPeerIds(),
      protocol: requestedProtocol,
      table: ports.table,
    }, ports.localCandidate, snapshotACK(round));
  }
}
