import { describe, expect, it } from 'vitest';
import { PROTOCOL_STORAGE_ACK, PROTOCOL_STORAGE_ACK_V2 } from '@origintrail-official/dkg-core';
import {
  selectCanonicalACKCandidatePeersWithDiagnostics,
  type ACKTableCandidateRanking,
} from '../src/ack-peer-selection.js';
import { selectACKCandidatePeersWithDiagnostics } from '../src/ack-peer-selection-compat.js';

function ranking(input: Partial<ACKTableCandidateRanking>): ACKTableCandidateRanking {
  return { ackHealthy: new Set(), members: new Set(), dialed: new Set(), stakeRank: new Map(), ...input };
}

function tiers(result: { diagnostics: { peerId: string; tier: string; reason: string }[] }): Record<string, string> {
  return Object.fromEntries(result.diagnostics.map((diagnostic) => [diagnostic.peerId, diagnostic.tier]));
}

describe('sharding-table ACK candidate tiers', () => {
  it('asks self, ACK-healthy peers, connected members, dialed members by stake, then unknown Cores', () => {
    const connected = ['unknown-1', 'member-b', 'dialed-low', 'healthy', 'dialed-high', 'member-a', 'unknown-2'];
    const result = selectCanonicalACKCandidatePeersWithDiagnostics({
      connectedPeers: connected,
      localCandidate: { peerId: 'self', available: true },
      capability: { mode: 'require', corePeers: new Set(connected) },
      protocol: PROTOCOL_STORAGE_ACK,
      table: ranking({
        ackHealthy: new Set(['healthy']),
        members: new Set(['healthy', 'member-a', 'member-b', 'dialed-low', 'dialed-high']),
        dialed: new Set(['dialed-low', 'dialed-high']),
        stakeRank: new Map([['dialed-high', 1], ['dialed-low', 7]]),
      }),
    });
    expect(result.peers).toEqual([
      'self', 'healthy', 'member-b', 'member-a', 'dialed-high', 'dialed-low', 'unknown-1', 'unknown-2',
    ]);
    expect(tiers(result)).toEqual({
      self: 'confirmedCore', healthy: 'ackHealthy', 'member-a': 'tableMember', 'member-b': 'tableMember',
      'dialed-high': 'tableDialed', 'dialed-low': 'tableDialed', 'unknown-1': 'confirmedCore', 'unknown-2': 'confirmedCore',
    });
  });

  it('keeps protocol preference inside a tier and lets preferred peers break only ties', () => {
    const connected = ['v1-member', 'v2-member', 'dialed-a', 'dialed-b', 'dialed-c', 'dialed-d'];
    const result = selectCanonicalACKCandidatePeersWithDiagnostics({
      connectedPeers: connected,
      capability: {
        mode: 'require',
        corePeers: new Set(connected),
        requestedProtocolPeers: new Set(['v2-member', 'dialed-a', 'dialed-b', 'dialed-c', 'dialed-d']),
      },
      protocol: PROTOCOL_STORAGE_ACK_V2,
      preferredACKPeerIds: ['dialed-b', 'dialed-d'],
      table: ranking({
        members: new Set(connected),
        dialed: new Set(['dialed-a', 'dialed-b', 'dialed-c', 'dialed-d']),
        stakeRank: new Map([['dialed-a', 0], ['dialed-b', 3]]),
      }),
    });
    // Stake outranks preference among dialed members; preference orders the unranked ones.
    expect(result.peers).toEqual(['v2-member', 'v1-member', 'dialed-a', 'dialed-b', 'dialed-d', 'dialed-c']);
    const v1 = result.diagnostics.find((diagnostic) => diagnostic.peerId === 'v1-member');
    expect(v1).toMatchObject({ tier: 'tableMember', reason: 'selected-protocol-fallback' });
  });

  it('keeps the allowlist and same-network admission restrictive for table members', () => {
    const connected = ['member-allowed', 'member-unlisted', 'member-foreign'];
    const result = selectCanonicalACKCandidatePeersWithDiagnostics({
      connectedPeers: connected,
      ackCandidatePeerIds: ['member-allowed', 'member-foreign'],
      verifiedSameNetworkPeerIds: new Set(['member-allowed', 'member-unlisted']),
      capability: { mode: 'require', corePeers: new Set(connected) },
      protocol: PROTOCOL_STORAGE_ACK,
      table: ranking({ members: new Set(connected) }),
    });
    expect(result.peers).toEqual(['member-allowed']);
    expect(result.diagnostics.map((diagnostic) => [diagnostic.peerId, diagnostic.reason])).toEqual([
      ['member-allowed', 'selected'],
      ['member-unlisted', 'not-allowlisted'],
      ['member-foreign', 'not-allowlisted'],
    ]);
  });

  it('flows through the compatibility selector unchanged', () => {
    const result = selectACKCandidatePeersWithDiagnostics({
      connectedPeers: ['unknown', 'member'],
      capability: { mode: 'require', corePeers: new Set(['unknown', 'member']) },
      protocol: PROTOCOL_STORAGE_ACK,
      table: ranking({ members: new Set(['member']) }),
    });
    expect(result.peers).toEqual(['member', 'unknown']);
    expect(tiers(result)).toEqual({ member: 'tableMember', unknown: 'confirmedCore' });
  });
});
