// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  joinAdmissionActiveMembers,
  joinPolicyMemberCount,
} from '../src/internal/context-graph-authority/join-admission-members.js';
import type {
  RegisteredContextGraphAuthority,
  RegisteredContextGraphAuthorityUnavailableReason,
} from '../src/registered-context-graph-authority.js';

const CONTEXT_GRAPH = 'join-admission-members';
const MEMBER = '0x00000000000000000000000000000000000000a1';
const PARTICIPANT = '0x00000000000000000000000000000000000000a2';
const REVOKED = '0x00000000000000000000000000000000000000a3';

interface OwnFacts {
  allowedAgents: string[];
  participantAgents: string[];
  revokedAgents: string[];
}

/** The agent surface the roster reads, with the roster sources it falls back between. */
function curator(input: {
  recoveryRoster: string[] | null;
  registered: RegisteredContextGraphAuthority;
  ownFacts?: Partial<OwnFacts>;
  /** The effective local member list of an unregistered graph. */
  localMembers?: string[];
  /** Called during the metadata read, to change an authority fact meanwhile. */
  duringMetadataRead?: () => void;
}) {
  let revision = 0;
  const agent = {
    contextGraphMetaProjection: {
      readContextGraphAuthorityFactsRevision: vi.fn(() => `rev-${revision}`),
    },
    getMemberRecoveryRosterSource: vi.fn(async () => input.recoveryRoster),
    resolveSwmRegisteredAuthority: vi.fn(async () => input.registered),
    getLocalMetadataMemberRecoveryGate: vi.fn(async () => {
      input.duringMetadataRead?.();
      return input.localMembers ?? null;
    }),
    getOwnCgMetaFacts: vi.fn(async (): Promise<OwnFacts> => {
      input.duringMetadataRead?.();
      return { allowedAgents: [], participantAgents: [], revokedAgents: [], ...input.ownFacts };
    }),
  };
  return { agent, bumpRevision: () => { revision += 1; } };
}

describe('the members a curator\'s join admission recognises (#3421)', () => {
  it('reads a registered public graph\'s members from the graph\'s own metadata, revoked ones left out', async () => {
    const { agent } = curator({
      recoveryRoster: null,
      registered: { kind: 'public', onChainId: 7n },
      ownFacts: {
        allowedAgents: [MEMBER, REVOKED, 'not-an-address'],
        participantAgents: [PARTICIPANT, MEMBER.toUpperCase().replace('0X', '0x')],
        revokedAgents: [REVOKED],
      },
    });

    await expect(joinAdmissionActiveMembers(agent, CONTEXT_GRAPH))
      .resolves.toEqual([ethers.getAddress(MEMBER), ethers.getAddress(PARTICIPANT)]);
    expect(agent.getOwnCgMetaFacts).toHaveBeenCalledWith(CONTEXT_GRAPH);
  });

  it('has no members for a registered public graph whose own metadata lists none', async () => {
    const { agent } = curator({ recoveryRoster: null, registered: { kind: 'public', onChainId: 7n } });

    await expect(joinAdmissionActiveMembers(agent, CONTEXT_GRAPH)).resolves.toBeNull();
  });

  it('keeps the member recovery roster of private and unregistered graphs', async () => {
    const { agent } = curator({
      recoveryRoster: [MEMBER],
      registered: { kind: 'private', onChainId: 7n, participantAgents: [MEMBER] },
    });

    await expect(joinAdmissionActiveMembers(agent, CONTEXT_GRAPH)).resolves.toEqual([MEMBER]);
    expect(agent.resolveSwmRegisteredAuthority).not.toHaveBeenCalled();
    expect(agent.getOwnCgMetaFacts).not.toHaveBeenCalled();
  });

  // This used to be "no members", which made the request of an invited agent
  // wait for an approval by hand whenever the chain did not answer.
  it.each<RegisteredContextGraphAuthorityUnavailableReason>([
    'chain-access-policy-timeout',
    'chain-access-policy-unavailable',
    'chain-participant-authority-unavailable',
    'chain-name-binding-unavailable',
    'authority-circuit-open',
    'local-chain-binding-unavailable',
    'local-existence-unavailable',
  ])('does not know the members while the registration cannot be read (%s)', async (reason) => {
    const { agent } = curator({
      recoveryRoster: null,
      registered: { kind: 'unavailable', reason, onChainId: 7n } as RegisteredContextGraphAuthority,
      ownFacts: { allowedAgents: [MEMBER] },
    });

    await expect(joinAdmissionActiveMembers(agent, CONTEXT_GRAPH)).rejects.toMatchObject({
      name: 'RetryableJoinAdmissionError',
      message: `The member list of "${CONTEXT_GRAPH}" could not be read (${reason}). Try again in a moment.`,
    });
    expect(agent.getOwnCgMetaFacts).not.toHaveBeenCalled();
  });

  it.each<RegisteredContextGraphAuthorityUnavailableReason>([
    'finalized-name-absence-unaccepted',
    'chain-access-policy-unknown',
    'chain-participant-authority-unsupported',
    'chain-participant-authority-invalid',
  ])('has no members when the registration gives none and asking again cannot change that (%s)', async (reason) => {
    const { agent } = curator({
      recoveryRoster: null,
      registered: { kind: 'unavailable', reason, onChainId: 7n } as RegisteredContextGraphAuthority,
    });

    await expect(joinAdmissionActiveMembers(agent, CONTEXT_GRAPH)).resolves.toBeNull();
  });

  it('takes the chain\'s member list when only the second read got an answer', async () => {
    const { agent } = curator({
      recoveryRoster: null,
      registered: { kind: 'private', onChainId: 7n, participantAgents: [MEMBER] },
    });

    await expect(joinAdmissionActiveMembers(agent, CONTEXT_GRAPH)).resolves.toEqual([MEMBER]);
  });

  it('reads an unregistered graph\'s own list again, and has no members when there is none', async () => {
    const listed = curator({ recoveryRoster: null, registered: { kind: 'unregistered' }, localMembers: [MEMBER] });
    await expect(joinAdmissionActiveMembers(listed.agent, CONTEXT_GRAPH)).resolves.toEqual([MEMBER]);

    const unlisted = curator({ recoveryRoster: null, registered: { kind: 'unregistered' } });
    await expect(joinAdmissionActiveMembers(unlisted.agent, CONTEXT_GRAPH)).resolves.toBeNull();
  });

  it('counts an unread list as unknown, or refuses where the count is needed', async () => {
    const unread = curator({
      recoveryRoster: null, registered: { kind: 'unavailable', reason: 'authority-circuit-open' },
    });
    await expect(joinPolicyMemberCount(unread.agent, CONTEXT_GRAPH, false)).resolves.toBeUndefined();
    await expect(joinPolicyMemberCount(unread.agent, CONTEXT_GRAPH, true))
      .rejects.toMatchObject({ name: 'RetryableJoinAdmissionError' });

    const read = curator({
      recoveryRoster: [MEMBER, MEMBER.toUpperCase().replace('0X', '0x'), PARTICIPANT],
      registered: { kind: 'unregistered' },
    });
    await expect(joinPolicyMemberCount(read.agent, CONTEXT_GRAPH, true)).resolves.toBe(2);
  });

  it.each(['public', 'unregistered'] as const)('does not know the members of a %s graph when an authority fact changed during the read', async (kind) => {
    const fixture = curator({
      recoveryRoster: null,
      registered: kind === 'public' ? { kind, onChainId: 7n } : { kind },
      ownFacts: { allowedAgents: [MEMBER] },
      localMembers: [MEMBER],
      duringMetadataRead: () => fixture.bumpRevision(),
    });

    await expect(joinAdmissionActiveMembers(fixture.agent, CONTEXT_GRAPH))
      .rejects.toMatchObject({ name: 'RetryableJoinAdmissionError' });
  });
});
