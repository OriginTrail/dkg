// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceAgentEncryptionKeyMissingError } from '@origintrail-official/dkg-publisher';
import {
  StoreOperationTimeoutError,
  StoreReadTransportFailure,
  StoreSchedulerBusyError,
} from '@origintrail-official/dkg-storage';
import {
  ContextGraphJoinAdmission,
  contextGraphJoinRequestDigest,
  type ContextGraphJoinAdmissionHost,
} from '../src/context-graph-join-admission.js';
import {
  JOIN_ADMISSION_KEY_READ_RETRY_DELAYS_MS,
  checkJoinAdmissionEncryptionKey,
  isStoreUnavailableForKeyRead,
  type JoinAdmissionKeyReadTiming,
} from '../src/context-graph-join-admission-key-read.js';
import { JoinAdmissionMembersUnreadError } from '../src/internal/context-graph-authority/join-admission-members.js';
import type { ContextGraphJoinAdmissionLockToken } from '../src/context-graph-join-admission-lock.js';
import type { PreparedContextGraphAgentInviteMutation } from '../src/dkg-agent-context-graph.js';
import type {
  ContextGraphJoinPolicyAuditEvent,
  ContextGraphJoinPolicyRecord,
  ContextGraphJoinPolicyStore,
} from '../src/dkg-agent-types.js';

const CONTEXT_GRAPH = 'join-admission-store-busy';
const OWNER_ADDRESS = '0x00000000000000000000000000000000000000b1';
const OWNER_DID = `did:dkg:agent:${OWNER_ADDRESS}`;
const AGENT = '0x00000000000000000000000000000000000000c2';
const CARRIER = '12D3KooWJoinAdmissionCarrier';
const POLICY: ContextGraphJoinPolicyRecord = {
  version: 1, contextGraphId: CONTEXT_GRAPH, mode: 'open', ownerDid: OWNER_DID,
  maxMembers: 10, maxApprovalsPerHour: 5, updatedAt: 4_242,
};

const storeBusy = () => new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'publisher.recipientKeys');

function delegation() {
  const issuedAtMs = Date.now() - 1_000;
  return {
    agentAddress: AGENT, scope: `cg-join:${CONTEXT_GRAPH}`, issuedAtMs, expiresAtMs: issuedAtMs + 60 * 60 * 1000,
    delegateePeerId: CARRIER, signature: '0xsigned',
  };
}

/** A clock that moves only when the repeat sleeps, unless a read moves it. */
function fakeTiming() {
  let now = 0;
  const sleeps: number[] = [];
  const timing: JoinAdmissionKeyReadTiming = {
    now: () => now,
    sleep: async (delayMs) => { sleeps.push(delayMs); now += delayMs; },
  };
  return { timing, sleeps, advance: (ms: number) => { now += ms; } };
}

/**
 * An open graph whose admission reaches the commit unless a test changes a
 * step. `keyReads` answers each key read in turn; the last answer repeats.
 */
function harness(keyReads: Array<() => void>, overrides: Partial<ContextGraphJoinAdmissionHost> = {}) {
  const audit: ContextGraphJoinPolicyAuditEvent[] = [];
  const policyStore = {
    load: vi.fn(async () => ({ ...POLICY })),
    save: vi.fn(async () => {}),
    appendAudit: vi.fn(async (event: ContextGraphJoinPolicyAuditEvent) => { audit.push(event); }),
    saveWithAudit: vi.fn(async () => {}),
    getAutomaticApprovalUsage: vi.fn(async () => ({ contextGraphApprovalsLastHour: 0, nodeApprovalsLastHour: 0 })),
    reserveAutomaticApproval: vi.fn(async () => ({ allowed: true, contextGraphApprovalsLastHour: 1, nodeApprovalsLastHour: 1 })),
    markAutomaticApprovalRepairPending: vi.fn(async () => true),
    releaseAutomaticApproval: vi.fn(async () => true),
    getAutomaticApprovalRepair: vi.fn(async () => null),
    commitAutomaticApproval: vi.fn(async () => true),
  } satisfies ContextGraphJoinPolicyStore;
  let keyRead = 0;
  // Retry marks as the agent keeps them: a marked request skips the join ingress limits.
  const retryMarks = new Map<string, { policyEpoch: number | undefined }>();
  const markKey = (contextGraphId: string, signed: { signature: string }) => `${contextGraphId}\0${signed.signature}`;
  const host = {
    policyStore,
    verifyJoinRequest: () => {},
    getRetryableAdmission: (contextGraphId, signed) => retryMarks.get(markKey(contextGraphId, signed)) ?? null,
    markRetryableAdmission: vi.fn((contextGraphId: string, signed: { signature: string }, policyEpoch?: number) => {
      retryMarks.set(markKey(contextGraphId, signed), { policyEpoch });
    }),
    clearRetryableAdmission: vi.fn((contextGraphId: string, signed: { signature: string }) => {
      retryMarks.delete(markKey(contextGraphId, signed));
    }),
    reserveIngress: vi.fn(() => () => {}),
    chargeVerifiedIngress: vi.fn(),
    validateEncryptionKeyBundle: () => {},
    cacheVerifiedEncryptionKeys: async () => {},
    withAdmissionLock: async (_cg, operation) => operation({} as ContextGraphJoinAdmissionLockToken),
    isPolicyDisableRequested: () => false,
    getContextGraphMeta: vi.fn(async () => ({ revokedAgents: [] as string[] })),
    getActiveMembers: async () => [OWNER_ADDRESS],
    getContextGraphOwner: async () => OWNER_DID,
    resolveLocalOwnerAddress: () => OWNER_ADDRESS,
    assertAlreadyMemberDelegationRefresh: async () => {},
    prepareMemberRefresh: async () => ({}) as PreparedContextGraphAgentInviteMutation,
    commitPreparedMemberRefresh: async () => {},
    hasRejectedJoinRequest: async () => false,
    notifyJoinRejection: () => {},
    getJoinRequestStatus: async () => null,
    hasJoinRequestRecord: async () => true,
    markJoinRequestApproved: async () => {},
    flushJoinApprovalDurably: async () => {},
    publishApprovalAuthorityProfile: async () => {},
    notifyJoinApproval: vi.fn(),
    countPendingJoinRequests: async () => 0,
    storePendingJoinRequest: async (_cg, _delegation, _name, beforePersist) => { await beforePersist(); return true; },
    emitPendingJoinRequest: vi.fn(),
    assertJoinPolicyTarget: async () => ({ ownerDid: OWNER_DID, ownerAgentAddress: OWNER_ADDRESS, memberCount: 1 }),
    assertActiveEncryptionKey: vi.fn(async () => {
      const answer = keyReads[Math.min(keyRead, keyReads.length - 1)];
      keyRead += 1;
      answer();
    }),
    prepareJoinRequestApproval: async () => ({}) as PreparedContextGraphAgentInviteMutation,
    commitPreparedJoinRequestApproval: vi.fn(async () => {}),
    ...overrides,
  } satisfies ContextGraphJoinAdmissionHost;
  const clock = fakeTiming();
  const log = { warn: vi.fn() };
  const admission = new ContextGraphJoinAdmission(host, { keyReadTiming: clock.timing, log: log as never });
  const signed = delegation();
  const process = () => admission.process({
    contextGraphId: CONTEXT_GRAPH, delegation: signed, requestGeneration: 'generation-1',
    agentName: 'requester', carrierPeerId: CARRIER,
  });
  const pendingAudit = () => audit.filter((event) => event.outcome === 'pending');
  return { host, policyStore, clock, log, signed, process, pendingAudit };
}

const ok = () => {};
const busy = () => { throw storeBusy(); };

describe('automatic join admission when the store is busy (#3366)', () => {
  it('admits after a retry when the store refuses the key read before the commit once', async () => {
    const { host, policyStore, clock, process, pendingAudit } = harness([ok, busy, ok]);

    await expect(process()).resolves.toEqual({ status: 'approved', autoApproved: true });
    expect(host.assertActiveEncryptionKey).toHaveBeenCalledTimes(3);
    expect(clock.sleeps).toEqual([JOIN_ADMISSION_KEY_READ_RETRY_DELAYS_MS[0]]);
    expect(host.commitPreparedJoinRequestApproval).toHaveBeenCalledTimes(1);
    expect(policyStore.releaseAutomaticApproval).not.toHaveBeenCalled();
    expect(pendingAudit()).toEqual([]);
  });

  it('admits after a retry when the store refuses the first key read', async () => {
    const { host, policyStore, process } = harness([busy, ok]);

    await expect(process()).resolves.toMatchObject({ status: 'approved' });
    expect(host.assertActiveEncryptionKey).toHaveBeenCalledTimes(3);
    expect(policyStore.reserveAutomaticApproval).toHaveBeenCalledTimes(1);
  });

  it('defers with a retryable answer, releases the reservation and writes no pending audit while the store stays busy', async () => {
    const { host, policyStore, clock, process, pendingAudit, signed } = harness([ok, busy]);

    const failure = await process().catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'RetryableJoinAdmissionError' });
    expect((failure as Error).message).toBe(
      `Automatic join admission for "${CONTEXT_GRAPH}" deferred: the store could not read the encryption key of `
        + `${AGENT} (Store scheduler queue wait timeout (normal: publisher.recipientKeys))`,
    );
    expect(clock.sleeps).toEqual([...JOIN_ADMISSION_KEY_READ_RETRY_DELAYS_MS]);
    expect(host.assertActiveEncryptionKey).toHaveBeenCalledTimes(1 + 1 + JOIN_ADMISSION_KEY_READ_RETRY_DELAYS_MS.length);
    expect(policyStore.releaseAutomaticApproval).toHaveBeenCalledTimes(1);
    expect(policyStore.releaseAutomaticApproval).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId: CONTEXT_GRAPH,
      requestDigest: contextGraphJoinRequestDigest(signed),
      policyEpoch: POLICY.updatedAt,
      reason: 'encryption-key-unreadable-before-commit',
    }));
    // No retry mark: it would waive the join ingress limits for the requester's next attempts.
    expect(host.markRetryableAdmission).not.toHaveBeenCalled();
    expect(host.getRetryableAdmission(CONTEXT_GRAPH, signed)).toBeNull();
    expect(host.commitPreparedJoinRequestApproval).not.toHaveBeenCalled();
    expect(policyStore.markAutomaticApprovalRepairPending).not.toHaveBeenCalled();
    // The request is stored and undecided. Its repeat is not new, so the owner hears of it now or never.
    expect(host.emitPendingJoinRequest).toHaveBeenCalledTimes(1);
    expect(pendingAudit()).toEqual([]);
  });

  it('defers before reserving when the first key read stays unreadable', async () => {
    const { host, policyStore, process, pendingAudit, signed } = harness([busy]);

    await expect(process()).rejects.toMatchObject({ name: 'RetryableJoinAdmissionError' });
    expect(policyStore.reserveAutomaticApproval).not.toHaveBeenCalled();
    expect(policyStore.releaseAutomaticApproval).not.toHaveBeenCalled();
    expect(host.markRetryableAdmission).not.toHaveBeenCalled();
    expect(host.getRetryableAdmission(CONTEXT_GRAPH, signed)).toBeNull();
    expect(pendingAudit()).toEqual([]);
  });

  it('makes every attempt of a deferred request pass the join ingress limits again', async () => {
    const { host, process } = harness([ok, busy]);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await expect(process()).rejects.toMatchObject({ name: 'RetryableJoinAdmissionError' });
      expect(host.reserveIngress).toHaveBeenCalledTimes(attempt);
      expect(host.chargeVerifiedIngress).toHaveBeenCalledTimes(attempt);
    }
  });

  it('does not repeat a read that ran into the store deadline, and does not call it a verdict', async () => {
    let clock: ReturnType<typeof fakeTiming> | undefined;
    const slowTimeout = () => {
      clock!.advance(10_000);
      throw new StoreOperationTimeoutError({ backend: 'oxigraph', operation: 'query', timeoutMs: 10_000 });
    };
    const run = harness([slowTimeout]);
    clock = run.clock;

    await expect(run.process()).rejects.toMatchObject({ name: 'RetryableJoinAdmissionError' });
    expect(run.host.assertActiveEncryptionKey).toHaveBeenCalledTimes(1);
    expect(run.clock.sleeps).toEqual([]);
  });

  it('keeps a request pending when its key is missing, as before', async () => {
    const missing = () => { throw new WorkspaceAgentEncryptionKeyMissingError([AGENT]); };
    const { host, policyStore, process, pendingAudit, log } = harness([missing]);

    await expect(process()).resolves.toEqual({
      status: 'pending', autoApproved: false, reason: 'verified-active-encryption-key-required',
    });
    expect(host.assertActiveEncryptionKey).toHaveBeenCalledTimes(1);
    expect(policyStore.reserveAutomaticApproval).not.toHaveBeenCalled();
    expect(pendingAudit()).toEqual([expect.objectContaining({ reason: 'verified-active-encryption-key-required' })]);
    expect(host.emitPendingJoinRequest).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.anything(),
      `Automatic join admission for "${CONTEXT_GRAPH}" left ${AGENT} pending: verified-active-encryption-key-required`);
  });

  it('keeps a request pending when its key is found invalid before the commit, and releases the reservation', async () => {
    const unverifiable = () => { throw new Error(`Unverifiable public encryption key for DKG agent ${AGENT}`); };
    const { policyStore, process, pendingAudit } = harness([ok, unverifiable]);

    await expect(process()).resolves.toMatchObject({ status: 'pending', reason: 'encryption-key-invalid-before-commit' });
    expect(policyStore.releaseAutomaticApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'encryption-key-invalid-before-commit', policyEpoch: POLICY.updatedAt }),
    );
    expect(pendingAudit()).toEqual([expect.objectContaining({ reason: 'encryption-key-invalid-before-commit' })]);
  });

  it('releases the reservation for every pending answer after it, and logs each one', async () => {
    let metaReads = 0;
    const { policyStore, process, log } = harness([ok], {
      // The third read of the graph's metadata is the final check before the commit.
      getContextGraphMeta: async () => ({ revokedAgents: (metaReads += 1) >= 3 ? [AGENT] : [] }),
    });

    await expect(process()).resolves.toMatchObject({ status: 'pending', reason: 'agent-revoked-before-commit' });
    expect(policyStore.releaseAutomaticApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'agent-revoked-before-commit' }),
    );
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('pending: agent-revoked-before-commit'));
  });

  it('still answers pending when the reservation cannot be released', async () => {
    const unverifiable = () => { throw new Error('Missing public encryption key'); };
    const { policyStore, process, log } = harness([ok, unverifiable]);
    policyStore.releaseAutomaticApproval.mockRejectedValueOnce(new Error('ledger unavailable'));

    await expect(process()).resolves.toMatchObject({ status: 'pending', reason: 'encryption-key-invalid-before-commit' });
    expect(log.warn).toHaveBeenCalledWith(expect.anything(),
      `Automatic join admission for "${CONTEXT_GRAPH}" could not release its approval reservation: ledger unavailable`);
  });

  it.each([
    ['policy-mode', 'policy-disabled-before-commit'],
    ['policy-epoch', 'policy-disabled-before-commit'],
    ['policy-owner', 'policy-disabled-before-commit'],
    ['target-error', 'policy-target-invalid-before-commit:authority changed'],
    ['target-owner', 'policy-owner-changed-before-commit'],
    ['member-cap', 'member-cap-reached-before-commit'],
  ] as const)('releases the reservation if %s changes before the membership commit', async (change, reason) => {
    let reserved = false;
    const otherOwnerDid = `did:dkg:agent:${AGENT}`;
    const run = harness([ok], {
      assertJoinPolicyTarget: async () => {
        if (reserved && change === 'target-error') throw new Error('authority changed');
        return { ownerDid: reserved && change === 'target-owner' ? otherOwnerDid : OWNER_DID,
          ownerAgentAddress: OWNER_ADDRESS, memberCount: 1 };
      },
      getActiveMembers: async () => reserved && change === 'member-cap'
        ? Array.from({ length: POLICY.maxMembers! }, (_, index) => `0x${index.toString(16).padStart(40, '0')}`)
        : [OWNER_ADDRESS],
    });
    run.policyStore.load.mockImplementation(async () => ({
      ...POLICY,
      ...(reserved && change === 'policy-mode' ? { mode: 'manual' as const } : {}),
      ...(reserved && change === 'policy-epoch' ? { updatedAt: POLICY.updatedAt + 1 } : {}),
      ...(reserved && change === 'policy-owner' ? { ownerDid: otherOwnerDid } : {}),
    }));
    run.policyStore.reserveAutomaticApproval.mockImplementation(async () => {
      reserved = true;
      return { allowed: true, contextGraphApprovalsLastHour: 1, nodeApprovalsLastHour: 1 };
    });
    await expect(run.process()).resolves.toMatchObject({ status: 'pending', autoApproved: false, reason });
    expect(reserved).toBe(true);
    expect(run.policyStore.releaseAutomaticApproval).toHaveBeenCalledTimes(1);
    expect(run.policyStore.releaseAutomaticApproval).toHaveBeenCalledWith(expect.objectContaining({ reason }));
    expect(run.pendingAudit()).toEqual([expect.objectContaining({ reason,
      eventType: change === 'member-cap' ? 'join_admission_throttled' : 'join_auto_decision' })]);
    expect(run.policyStore.markAutomaticApprovalRepairPending).not.toHaveBeenCalled();
    expect(run.host.commitPreparedJoinRequestApproval).not.toHaveBeenCalled();
    expect(run.host.markRetryableAdmission).not.toHaveBeenCalled();
  });

  it.each(['prepare', 'repair-record-false', 'repair-record-error'] as const)(
    'releases exactly once when preparation ends at %s', async step => {
      const run = harness([ok], step === 'prepare' ? {
        prepareJoinRequestApproval: async () => { throw new Error('preparation failed'); },
      } : {});
      if (step === 'repair-record-false') run.policyStore.markAutomaticApprovalRepairPending.mockResolvedValueOnce(false);
      if (step === 'repair-record-error') run.policyStore.markAutomaticApprovalRepairPending.mockRejectedValueOnce(new Error('ledger unavailable'));
      await expect(run.process()).resolves.toMatchObject({ status: 'pending', autoApproved: false });
      expect(run.policyStore.releaseAutomaticApproval).toHaveBeenCalledTimes(1);
      expect(run.pendingAudit()).toHaveLength(1);
      expect(run.host.commitPreparedJoinRequestApproval).not.toHaveBeenCalled();
      expect(run.host.markRetryableAdmission).not.toHaveBeenCalled();
    },
  );

  it.each(['membership', 'audit', 'profile', 'notice'] as const)(
    'retains the repair reservation after a %s commit failure, and tells the owner of the stored request', async step => {
      const fail = () => { throw new Error('commit interrupted'); };
      const run = harness([ok], {
        ...(step === 'membership' ? { commitPreparedJoinRequestApproval: async () => fail() } : {}),
        ...(step === 'profile' ? { publishApprovalAuthorityProfile: async () => fail() } : {}),
        ...(step === 'notice' ? { notifyJoinApproval: fail } : {}),
      });
      if (step === 'audit') run.policyStore.commitAutomaticApproval.mockResolvedValueOnce(false);
      await expect(run.process()).rejects.toMatchObject({ name: 'RetryableJoinAdmissionError' });
      expect(run.policyStore.markAutomaticApprovalRepairPending).toHaveBeenCalledTimes(1);
      expect(run.policyStore.releaseAutomaticApproval).not.toHaveBeenCalled();
      expect(run.host.markRetryableAdmission).toHaveBeenCalledWith(CONTEXT_GRAPH, run.signed, POLICY.updatedAt);
      expect(run.pendingAudit()).toEqual([]);
      expect(run.host.emitPendingJoinRequest).toHaveBeenCalledTimes(1);
    },
  );

  it('logs no warning for a request a manual policy keeps pending', async () => {
    const { policyStore, process, log, pendingAudit } = harness([ok]);
    policyStore.load.mockResolvedValue({ ...POLICY, mode: 'manual' });

    await expect(process()).resolves.toMatchObject({ status: 'pending', reason: 'manual-policy' });
    expect(log.warn).not.toHaveBeenCalled();
    expect(pendingAudit()).toEqual([]);
  });
});

describe('join admission when the member list cannot be read', () => {
  const unread = () => { throw new JoinAdmissionMembersUnreadError(CONTEXT_GRAPH, 'chain-access-policy-timeout'); };

  it('does not finish a recorded approval that the owner has rejected since', async () => {
    const run = harness([ok], {
      getActiveMembers: async () => [OWNER_ADDRESS, AGENT], hasRejectedJoinRequest: async () => true,
    });
    run.policyStore.getAutomaticApprovalRepair.mockResolvedValue(
      { policyEpoch: POLICY.updatedAt, actor: OWNER_DID, agentAddress: AGENT } as never,
    );

    await expect(run.process()).rejects.toThrow(/already rejected/);
    expect(run.policyStore.commitAutomaticApproval).not.toHaveBeenCalled();
    expect(run.host.notifyJoinApproval).not.toHaveBeenCalled();
  });

  it('finishes a recorded approval with the repeat, when the list could not be read at first', async () => {
    let answers = false;
    const storePendingJoinRequest = vi.fn(async () => true);
    const run = harness([ok], {
      getActiveMembers: async () => (answers ? [OWNER_ADDRESS, AGENT] : unread()), storePendingJoinRequest,
    });
    run.policyStore.getAutomaticApprovalRepair.mockResolvedValue(
      { policyEpoch: POLICY.updatedAt, actor: OWNER_DID, agentAddress: AGENT } as never,
    );

    await expect(run.process()).rejects.toBeInstanceOf(JoinAdmissionMembersUnreadError);
    expect(run.policyStore.commitAutomaticApproval).not.toHaveBeenCalled();
    expect(run.host.notifyJoinApproval).not.toHaveBeenCalled();
    expect(run.pendingAudit()).toEqual([]);

    answers = true;
    await expect(run.process()).resolves.toEqual({ status: 'approved', autoApproved: true, alreadyMember: true });
    expect(run.policyStore.commitAutomaticApproval).toHaveBeenCalledTimes(1);
    expect(run.host.notifyJoinApproval).toHaveBeenCalledTimes(1);
    // The approval was given before, so the request never waits for the owner again.
    expect(storePendingJoinRequest).not.toHaveBeenCalled();
  });

  it('does not compare the member limit with a count that could not be read', async () => {
    const { host, policyStore, process, pendingAudit } = harness([ok], {
      assertJoinPolicyTarget: async () => unread(),
    });

    await expect(process()).rejects.toBeInstanceOf(JoinAdmissionMembersUnreadError);
    expect(policyStore.reserveAutomaticApproval).not.toHaveBeenCalled();
    expect(host.commitPreparedJoinRequestApproval).not.toHaveBeenCalled();
    expect(pendingAudit()).toEqual([]);
  });

  it.each(['count', 'list'] as const)('admits nobody when the %s before the commit cannot be read', async (last) => {
    let reserved = false;
    const target = { ownerDid: OWNER_DID, ownerAgentAddress: OWNER_ADDRESS, memberCount: 1 };
    const { host, policyStore, process, pendingAudit } = harness([ok], {
      assertJoinPolicyTarget: async () => (reserved && last === 'count' ? unread() : target),
      getActiveMembers: async () => (reserved && last === 'list' ? unread() : [OWNER_ADDRESS]),
    });
    policyStore.reserveAutomaticApproval.mockImplementation(async () => {
      reserved = true;
      return { allowed: true, contextGraphApprovalsLastHour: 1, nodeApprovalsLastHour: 1 };
    });

    await expect(process()).rejects.toBeInstanceOf(JoinAdmissionMembersUnreadError);
    expect(reserved).toBe(true);
    expect(host.commitPreparedJoinRequestApproval).not.toHaveBeenCalled();
    expect(policyStore.releaseAutomaticApproval).toHaveBeenCalledTimes(1);
    expect(policyStore.releaseAutomaticApproval)
      .toHaveBeenCalledWith(expect.objectContaining({ reason: 'member-list-unread-before-commit' }));
    expect(pendingAudit()).toEqual([]);
  });
});

describe('checkJoinAdmissionEncryptionKey', () => {
  it('waits on the real clock before it reads again', async () => {
    let reads = 0;
    const startedAt = performance.now();
    await expect(checkJoinAdmissionEncryptionKey(async () => {
      reads += 1;
      if (reads === 1) throw storeBusy();
    })).resolves.toEqual({ kind: 'active' });
    expect(reads).toBe(2);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(JOIN_ADMISSION_KEY_READ_RETRY_DELAYS_MS[0] - 5);
  });
});

describe('isStoreUnavailableForKeyRead', () => {
  it('treats a busy, timed-out or unreachable store as no verdict on the key, also as a cause', () => {
    expect(isStoreUnavailableForKeyRead(storeBusy())).toBe(true);
    expect(isStoreUnavailableForKeyRead(new StoreOperationTimeoutError({ backend: 'b', operation: 'query' }))).toBe(true);
    expect(isStoreUnavailableForKeyRead(new StoreReadTransportFailure(new Error('socket hang up')))).toBe(true);
    expect(isStoreUnavailableForKeyRead(new Error('wrapped', { cause: storeBusy() }))).toBe(true);
  });

  it('keeps every resolved key failure and unreadable value a verdict', () => {
    expect(isStoreUnavailableForKeyRead(new WorkspaceAgentEncryptionKeyMissingError([AGENT]))).toBe(false);
    expect(isStoreUnavailableForKeyRead(new Error('Too many public encryption-key candidates'))).toBe(false);
    expect(isStoreUnavailableForKeyRead(new Error('Store scheduler queue full (normal: x)'))).toBe(false);
    expect(isStoreUnavailableForKeyRead('busy')).toBe(false);
    expect(isStoreUnavailableForKeyRead(Object.defineProperty({}, 'code', { get() { throw new Error('unreadable'); } })))
      .toBe(false);
  });
});
