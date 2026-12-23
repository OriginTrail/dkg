// SPDX-License-Identifier: Apache-2.0

// The receiver's second look at the agent gate of a shared-memory write whose
// signer its projected gate lacked (`swm-write-gate-refresh.ts`). The projected
// gate here is the join-time roster of a private graph: the local member and
// the curator. A member approved after that roster was taken writes into the
// graph; the injected refresh oracle stands in for the agent's fresh read of the
// canonical gate after a curator metadata refresh.
import { verifiedPromotionEvidence } from '../src/verified-promotion.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import {
  TypedEventBus,
  toAgentDid,
  computeGossipSigningPayload,
  contextGraphDataUri,
  contextGraphSharedMemoryUri,
  decodeWorkspacePublishRequest,
  encodeEncryptedWorkspacePayload,
  encodeGossipEnvelope,
  encryptWorkspacePayload,
  generateWorkspaceRecipientEncryptionKey,
  GOSSIP_ENVELOPE_VERSION,
  GOSSIP_TYPE_WORKSPACE_PUBLISH,
  type GossipEnvelopeMsg,
  type WorkspaceRecipientEncryptionKey,
} from '@origintrail-official/dkg-core';
import { SharedMemoryHandler } from '../src/index.js';
import {
  AGENT_ENVELOPE_INVALID,
  AGENT_ENVELOPE_VERIFIED,
  admitAgentSigner,
  retryAgentEnvelopeWithRefreshedGate,
  type AgentEnvelopeVerdict,
  type SwmAgentGateRefreshOracle,
  type SwmAgentGateRefreshResult,
} from '../src/swm-write-gate-refresh.js';
import { encodeRootlessWorkspaceRequest } from './_helpers/rootless-workspace.js';

const CONTEXT_GRAPH_ID = 'workspace-handler-agent-gate-refresh';
const DATA_GRAPH = contextGraphDataUri(CONTEXT_GRAPH_ID);
const WORKSPACE_GRAPH = contextGraphSharedMemoryUri(CONTEXT_GRAPH_ID);
const PEER_ID = '12D3KooWAgentGateRefreshPeer';
const OTHER_PEER_ID = '12D3KooWAgentGateRefreshOtherPeer';
const ENTITY = 'urn:test:workspace-handler-agent-gate-refresh';

const localMember = ethers.Wallet.createRandom();
const curator = ethers.Wallet.createRandom();
const newMember = ethers.Wallet.createRandom();
const PROJECTED_GATE = [localMember.address, curator.address];
const FRESH_GATE = [...PROJECTED_GATE, newMember.address];
const PERMANENT = { applied: false, retryable: false, reason: 'agent envelope verification failed' };

let store: OxigraphStore;
let recipientKey: WorkspaceRecipientEncryptionKey;

function workspaceMessage(name: string, operationId: string): Uint8Array {
  return encodeRootlessWorkspaceRequest({
    contextGraphId: CONTEXT_GRAPH_ID,
    nquads: new TextEncoder().encode(
      `<${ENTITY}> <http://schema.org/name> "${name}" <${DATA_GRAPH}> .`,
    ),
    publisherPeerId: PEER_ID,
    shareOperationId: operationId,
    timestampMs: Date.now(),
  });
}

async function signWorkspaceMessage(
  wallet: ethers.HDNodeWallet,
  payload: Uint8Array,
  overrides: Partial<GossipEnvelopeMsg> = {},
): Promise<Uint8Array> {
  const timestamp = new Date().toISOString();
  const signature = await wallet.signMessage(
    computeGossipSigningPayload(GOSSIP_TYPE_WORKSPACE_PUBLISH, CONTEXT_GRAPH_ID, timestamp, payload),
  );
  return encodeGossipEnvelope({
    version: GOSSIP_ENVELOPE_VERSION,
    type: GOSSIP_TYPE_WORKSPACE_PUBLISH,
    contextGraphId: CONTEXT_GRAPH_ID,
    agentAddress: wallet.address,
    timestamp,
    signature: ethers.getBytes(signature),
    payload,
    ...overrides,
  });
}

async function encryptWorkspaceMessage(senderAddress: string, payload: Uint8Array): Promise<Uint8Array> {
  const request = decodeWorkspacePublishRequest(payload);
  return encodeEncryptedWorkspacePayload(await encryptWorkspacePayload({
    contextGraphId: request.contextGraphId,
    senderIdentity: `did:dkg:agent:${senderAddress}`,
    operationId: request.operationId || request.shareOperationId,
    shareOperationId: request.shareOperationId,
    timestampMs: request.timestampMs,
    subGraphName: request.subGraphName,
    plaintext: payload,
    recipients: [recipientKey],
  }));
}

/** A signed, encrypted write by `writer`, with envelope `overrides` applied after signing. */
async function writeBy(
  writer: ethers.HDNodeWallet,
  name: string,
  overrides: Partial<GossipEnvelopeMsg> = {},
): Promise<Uint8Array> {
  const operationId = `ws-gate-refresh-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const encrypted = await encryptWorkspaceMessage(writer.address, workspaceMessage(name, operationId));
  return signWorkspaceMessage(writer, encrypted, overrides);
}

/** A receiving member of a private graph whose projected gate is the join-time roster. */
function createHandler(
  agentGateRefreshOracle?: SwmAgentGateRefreshOracle,
  overrides: { allowedPeers?: string[]; localAgentAddresses?: string[]; allowedAgents?: string[]; revokedAgents?: string[] } = {},
): SharedMemoryHandler {
  return new SharedMemoryHandler(store, new TypedEventBus(), {
    sharedMemoryOwnedEntities: new Map(),
    localAgentAddresses: () => overrides.localAgentAddresses ?? [localMember.address],
    workspaceRecipientPrivateKeys: () => [recipientKey],
    contextGraphMetaOracle: async () => ({
      accessPolicy: 'private',
      allowedAgents: overrides.allowedAgents ?? PROJECTED_GATE,
      participantAgents: [],
      revokedAgents: overrides.revokedAgents ?? [],
      ...(overrides.allowedPeers === undefined ? {} : { allowedPeers: overrides.allowedPeers }),
    }),
    ...(agentGateRefreshOracle === undefined ? {} : { agentGateRefreshOracle }),
  });
}

const freshGateOracle = () =>
  vi.fn<SwmAgentGateRefreshOracle>(async () => ({ kind: 'available', agentAddresses: FRESH_GATE }));

async function storedName(): Promise<string | undefined> {
  const result = await store.query(
    `SELECT ?o WHERE { GRAPH ?g { <${ENTITY}> <http://schema.org/name> ?o } ` +
      `FILTER(STRSTARTS(STR(?g), "${WORKSPACE_GRAPH}/")) }`,
  );
  if (result.type !== 'bindings') return undefined;
  return result.bindings[0]?.['o'];
}

describe('SharedMemoryHandler: second look at the agent gate for a signer the projected gate lacked', () => {
  beforeEach(() => {
    store = new OxigraphStore();
    recipientKey = generateWorkspaceRecipientEncryptionKey(
      `did:dkg:agent:${localMember.address}`,
      `did:dkg:agent:${localMember.address}#test-x25519`,
    );
  });

  it('applies a write by a member the refreshed gate contains, asking the oracle once for that signer and peer', async () => {
    const oracle = freshGateOracle();
    const handler = createHandler(oracle);

    const outcome = await handler.handle(await writeBy(newMember, 'Late Member'), PEER_ID);

    expect(outcome).toMatchObject({ applied: true });
    expect(oracle).toHaveBeenCalledTimes(1);
    expect(oracle).toHaveBeenCalledWith(CONTEXT_GRAPH_ID, ethers.getAddress(newMember.address), PEER_ID);
    await expect(storedName()).resolves.toBe('"Late Member"');
    expect(verifiedPromotionEvidence(store, CONTEXT_GRAPH_ID)).toMatchObject([
      { publisherPeerId: PEER_ID, author: expect.stringMatching(new RegExp(newMember.address, 'i')) },
    ]);
  });

  it('withholds a new live receipt while the stored author differs after trusted replay', async () => {
    const handler = createHandler(freshGateOracle());
    const wire = await writeBy(newMember, 'Attribution');
    expect(await handler.handle(wire, OTHER_PEER_ID, undefined, { trustedReplay: true })).toMatchObject({ applied: true });
    const evidence = () => verifiedPromotionEvidence(store, CONTEXT_GRAPH_ID);
    expect(evidence()).toHaveLength(0);
    const setAuthor = async (from: string, to: string) => {
      const triple = (agent: string) => `?s <http://www.w3.org/ns/prov#wasAttributedTo> <${toAgentDid(agent)}>`;
      await store.update(`DELETE { GRAPH ?g { ${triple(from)} } } INSERT { GRAPH ?g { ${triple(to)} } }
        WHERE { GRAPH ?g { ${triple(from)} } }`);
    };
    await setAuthor(newMember.address, curator.address);
    expect(await handler.handle(wire, PEER_ID)).toMatchObject({ applied: true });
    expect(evidence()).toHaveLength(0);
    await setAuthor(curator.address, newMember.address);
    expect(await handler.handle(wire, PEER_ID)).toMatchObject({ applied: true });
    expect(evidence()).toMatchObject([{ publisherPeerId: PEER_ID, author: expect.stringMatching(new RegExp(newMember.address, 'i')) }]);
  });

  it('credits exact live replay only after verifying the stored author, preserving evidence through a read error', async () => {
    const handler = createHandler(freshGateOracle());
    const wire = await writeBy(newMember, 'Replay');
    expect(await handler.handle(wire, PEER_ID)).toMatchObject({ applied: true });
    const before = verifiedPromotionEvidence(store, CONTEXT_GRAPH_ID);
    expect(before).toHaveLength(1);
    const query = store.query.bind(store);
    let checks = 0;
    const spy = vi.spyOn(store, 'query').mockImplementation(async (...args) => {
      if (args[0].startsWith('ASK') && args[0].includes('prov#wasAttributedTo')) {
        if (++checks === 2) throw new Error('metadata read offline');
      }
      return query(...args);
    });
    try {
      for (let n = 0; n < 2; n++) {
        expect(await handler.handle(wire, PEER_ID)).toMatchObject({ applied: true });
        expect(verifiedPromotionEvidence(store, CONTEXT_GRAPH_ID)).toEqual(before);
      }
      expect(checks).toBe(2);
    } finally { spy.mockRestore(); }
  });

  it('answers a retryable rejection when the fresh gate authority is unavailable but can heal', async () => {
    const handler = createHandler(async () => ({
      kind: 'unavailable',
      reason: 'chain-participant-authority-unavailable',
      retryable: true,
    }));

    const outcome = await handler.handle(await writeBy(newMember, 'Gate Unavailable'), PEER_ID);

    expect(outcome).toMatchObject({ applied: false, retryable: true, reason: 'agent envelope verification failed' });
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('keeps the rejection permanent when the fresh gate authority is unavailable for good', async () => {
    const handler = createHandler(async () => ({
      kind: 'unavailable',
      reason: 'chain-participant-authority-unsupported',
      retryable: false,
    }));

    const outcome = await handler.handle(await writeBy(newMember, 'Gate Unsupported'), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('rejects permanently when the fresh gate still excludes the signer', async () => {
    const oracle = vi.fn<SwmAgentGateRefreshOracle>(async () => ({ kind: 'available', agentAddresses: PROJECTED_GATE }));
    const handler = createHandler(oracle);

    const outcome = await handler.handle(await writeBy(newMember, 'Still Excluded'), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    expect(oracle).toHaveBeenCalledTimes(1);
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('rejects permanently when the refreshed gate has no agent roster at all', async () => {
    const handler = createHandler(async () => ({ kind: 'ungated' }));

    const outcome = await handler.handle(await writeBy(newMember, 'Ungated'), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('answers a retryable rejection when the oracle itself throws', async () => {
    const handler = createHandler(async () => { throw new Error('refresh exploded'); });

    const outcome = await handler.handle(await writeBy(newMember, 'Oracle Threw'), PEER_ID);

    expect(outcome).toMatchObject({ applied: false, retryable: true });
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('does not consult the oracle for a sender the peer allowlist excludes, whatever key it signs with', async () => {
    const oracle = freshGateOracle();
    const handler = createHandler(oracle, { allowedPeers: [OTHER_PEER_ID] });

    for (const key of [newMember, ethers.Wallet.createRandom(), ethers.Wallet.createRandom()]) {
      const outcome = await handler.handle(await writeBy(key, `Excluded Peer ${key.address.slice(2, 8)}`), PEER_ID);
      expect(outcome).toMatchObject(PERMANENT);
    }
    expect(oracle).not.toHaveBeenCalled();
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('still consults the oracle for a sender the peer allowlist admits', async () => {
    const oracle = freshGateOracle();
    const handler = createHandler(oracle, { allowedPeers: [PEER_ID] });

    const outcome = await handler.handle(await writeBy(newMember, 'Admitted Peer'), PEER_ID);

    expect(outcome).toMatchObject({ applied: true });
    expect(oracle).toHaveBeenCalledTimes(1);
  });

  it('judges the sender from the peer gate of the refreshed metadata, not the snapshot taken before the refresh', async () => {
    // Before the refresh the metadata admits the sending peer and excludes the
    // writer; the refresh installs metadata that admits the writer but restricts
    // peers to another one. Neither snapshot authorizes both, so nothing applies.
    let allowedPeers = [PEER_ID];
    const oracle = vi.fn<SwmAgentGateRefreshOracle>(async () => {
      allowedPeers = [OTHER_PEER_ID];
      return { kind: 'available', agentAddresses: FRESH_GATE };
    });
    const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
      sharedMemoryOwnedEntities: new Map(),
      localAgentAddresses: () => [localMember.address],
      workspaceRecipientPrivateKeys: () => [recipientKey],
      contextGraphMetaOracle: async () => ({
        accessPolicy: 'private',
        allowedAgents: PROJECTED_GATE,
        participantAgents: [],
        revokedAgents: [],
        allowedPeers,
      }),
      agentGateRefreshOracle: oracle,
    });

    const outcome = await handler.handle(await writeBy(newMember, 'Peer Removed During Refresh'), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    expect(oracle).toHaveBeenCalledTimes(1);
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('never consults the oracle for a signer the local metadata explicitly revoked: a tombstone stands', async () => {
    // Re-invited on chain, but the local allowlist write failed and the
    // revocation tombstone is still there: the fresh chain roster must not lift it.
    const oracle = freshGateOracle();
    const handler = createHandler(oracle, { allowedAgents: FRESH_GATE, revokedAgents: [newMember.address] });

    const outcome = await handler.handle(await writeBy(newMember, 'Revoked Locally'), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    expect(oracle).not.toHaveBeenCalled();
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('rejects when the metadata the refresh installs revokes the signer the fresh gate contains', async () => {
    let revokedAgents: string[] = [];
    const oracle = vi.fn<SwmAgentGateRefreshOracle>(async () => {
      revokedAgents = [newMember.address];
      return { kind: 'available', agentAddresses: FRESH_GATE };
    });
    const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
      sharedMemoryOwnedEntities: new Map(),
      localAgentAddresses: () => [localMember.address],
      workspaceRecipientPrivateKeys: () => [recipientKey],
      contextGraphMetaOracle: async () => ({
        accessPolicy: 'private', allowedAgents: PROJECTED_GATE, participantAgents: [], revokedAgents,
      }),
      agentGateRefreshOracle: oracle,
    });

    const outcome = await handler.handle(await writeBy(newMember, 'Revoked During Refresh'), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    expect(oracle).toHaveBeenCalledTimes(1);
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('a receiver whose only agent is revoked locally admits nothing, whatever the fresh authority lists', async () => {
    // The projected gate subtracts the receiver's own tombstone; the fresh roster
    // from the authority still lists that agent (and the writer). Local
    // membership is judged on the fresh roster minus local tombstones.
    const oracle = freshGateOracle();
    const handler = createHandler(oracle, { revokedAgents: [localMember.address] });

    const outcome = await handler.handle(await writeBy(newMember, 'Receiver Revoked'), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    expect(oracle).toHaveBeenCalledTimes(1);
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('keeps the local-membership check on the fresh gate', async () => {
    const oracle = freshGateOracle();
    const stranger = ethers.Wallet.createRandom();
    const handler = createHandler(oracle, { localAgentAddresses: [stranger.address] });

    const outcome = await handler.handle(await writeBy(newMember, 'No Local Member'), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    expect(oracle).toHaveBeenCalledTimes(1);
    await expect(storedName()).resolves.toBeUndefined();
  });

  it.each<[string, (wallet: ethers.HDNodeWallet) => Partial<GossipEnvelopeMsg>]>([
    ['the claimed agent is not the signer', () => ({ agentAddress: curator.address })],
    ['the signature is missing', () => ({ signature: new Uint8Array() })],
    ['the signature is not a signature', () => ({ signature: new Uint8Array(65).fill(7) })],
    ['the timestamp is not a date', () => ({ timestamp: 'yesterday-ish' })],
  ])('does not consult the oracle when %s', async (_label, overrides) => {
    const oracle = freshGateOracle();
    const handler = createHandler(oracle);

    const outcome = await handler.handle(await writeBy(newMember, `Invalid ${_label}`, overrides(newMember)), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    expect(oracle).not.toHaveBeenCalled();
    await expect(storedName()).resolves.toBeUndefined();
  });

  it('does not consult the oracle for a writer the projected gate already contains', async () => {
    const oracle = freshGateOracle();
    const handler = createHandler(oracle);

    const outcome = await handler.handle(await writeBy(curator, 'Known Writer'), PEER_ID);

    expect(outcome).toMatchObject({ applied: true });
    expect(oracle).not.toHaveBeenCalled();
    await expect(storedName()).resolves.toBe('"Known Writer"');
  });

  it('without an oracle a signer outside the projected gate is rejected permanently, as before', async () => {
    const handler = createHandler();

    const outcome = await handler.handle(await writeBy(newMember, 'No Oracle'), PEER_ID);

    expect(outcome).toMatchObject(PERMANENT);
    await expect(storedName()).resolves.toBeUndefined();
  });
});

describe('admitAgentSigner', () => {
  const base = { contextGraphId: CONTEXT_GRAPH_ID, agentGateAddresses: FRESH_GATE, logWarn: () => {} };

  it('admits a signer of the gate when the local node holds an agent of the gate', async () => {
    await expect(admitAgentSigner({
      ...base, signer: newMember.address, requireLocalMembership: true, localAgentAddresses: () => [localMember.address],
    })).resolves.toEqual(AGENT_ENVELOPE_VERIFIED);
  });

  it('reports a gate miss with the signer, before any local-membership read', async () => {
    const localAgentAddresses = vi.fn(() => [localMember.address]);
    await expect(admitAgentSigner({
      ...base, signer: ethers.Wallet.createRandom().address.toLowerCase(), requireLocalMembership: true, localAgentAddresses,
    })).resolves.toMatchObject({ kind: 'gate-miss' });
    expect(localAgentAddresses).not.toHaveBeenCalled();
  });

  it('is invalid when the local node holds no agent of the gate, unless local membership is not required', async () => {
    const stranger = ethers.Wallet.createRandom().address;
    await expect(admitAgentSigner({
      ...base, signer: newMember.address, requireLocalMembership: true, localAgentAddresses: async () => [stranger],
    })).resolves.toEqual(AGENT_ENVELOPE_INVALID);
    await expect(admitAgentSigner({
      ...base, signer: newMember.address, requireLocalMembership: false, localAgentAddresses: async () => [stranger],
    })).resolves.toEqual(AGENT_ENVELOPE_VERIFIED);
    await expect(admitAgentSigner({
      ...base, signer: newMember.address, requireLocalMembership: true, localAgentAddresses: undefined,
    })).resolves.toEqual(AGENT_ENVELOPE_VERIFIED);
  });
});

describe('retryAgentEnvelopeWithRefreshedGate', () => {
  const gateMiss: AgentEnvelopeVerdict = { kind: 'gate-miss', signer: newMember.address.toLowerCase() };
  const metadata = (revoked: string[] = [], allowedPeers: string[] | null = null) => ({
    revokedAgents: new Set(revoked.map((a) => a.toLowerCase())),
    allowedPeers,
  });
  const base = {
    verdict: gateMiss,
    contextGraphId: CONTEXT_GRAPH_ID,
    fromPeerId: PEER_ID,
    trustedReplay: false,
    allowedPeers: null,
    localAgentAddresses: () => [localMember.address],
    revokedAgents: new Set<string>(),
    readRefreshedMetadata: async () => metadata(),
    logWarn: () => {},
    logInfo: () => {},
  };

  it('admits the signer against the fresh gate and reports its answer', async () => {
    const info = vi.fn();
    const oracle = freshGateOracle();
    await expect(retryAgentEnvelopeWithRefreshedGate({ ...base, logInfo: info, oracle }))
      .resolves.toEqual({ accepted: true });
    expect(oracle).toHaveBeenCalledWith(CONTEXT_GRAPH_ID, ethers.getAddress(newMember.address), PEER_ID);
    expect(info).toHaveBeenCalledTimes(1);

    await expect(retryAgentEnvelopeWithRefreshedGate({
      ...base,
      oracle: async () => ({ kind: 'available', agentAddresses: PROJECTED_GATE }),
    })).resolves.toEqual({ accepted: false, retryable: false });
  });

  it('passes a verified verdict through and never asks for anything else', async () => {
    const oracle = freshGateOracle();
    await expect(retryAgentEnvelopeWithRefreshedGate({ ...base, verdict: AGENT_ENVELOPE_VERIFIED, oracle }))
      .resolves.toEqual({ accepted: true });
    await expect(retryAgentEnvelopeWithRefreshedGate({ ...base, verdict: AGENT_ENVELOPE_INVALID, oracle }))
      .resolves.toEqual({ accepted: false, retryable: false });
    await expect(retryAgentEnvelopeWithRefreshedGate({ ...base, oracle: undefined }))
      .resolves.toEqual({ accepted: false, retryable: false });
    await expect(retryAgentEnvelopeWithRefreshedGate({ ...base, allowedPeers: [OTHER_PEER_ID], oracle }))
      .resolves.toEqual({ accepted: false, retryable: false });
    await expect(retryAgentEnvelopeWithRefreshedGate({
      ...base, oracle, revokedAgents: new Set([newMember.address.toLowerCase()]),
    })).resolves.toEqual({ accepted: false, retryable: false });
    expect(oracle).not.toHaveBeenCalled();
  });

  it('on trusted replay the relaying host need not be in the peer allowlist, before or after the refresh', async () => {
    const oracle = freshGateOracle();
    await expect(retryAgentEnvelopeWithRefreshedGate({
      ...base, oracle, trustedReplay: true, allowedPeers: [OTHER_PEER_ID], readRefreshedMetadata: async () => metadata([], [OTHER_PEER_ID]),
    })).resolves.toEqual({ accepted: true });
    expect(oracle).toHaveBeenCalledTimes(1);
  });

  it('re-runs the peer allowlist and the revocations on the metadata the refresh installed', async () => {
    const oracle = freshGateOracle();
    await expect(retryAgentEnvelopeWithRefreshedGate({
      ...base, oracle, allowedPeers: [PEER_ID], readRefreshedMetadata: async () => metadata([], [OTHER_PEER_ID]),
    })).resolves.toEqual({ accepted: false, retryable: false });
    await expect(retryAgentEnvelopeWithRefreshedGate({
      ...base, oracle, readRefreshedMetadata: async () => metadata([newMember.address]),
    })).resolves.toEqual({ accepted: false, retryable: false });
    // The receiver's own agent revoked by the refreshed metadata: no local member on the fresh roster.
    await expect(retryAgentEnvelopeWithRefreshedGate({
      ...base, oracle, readRefreshedMetadata: async () => metadata([localMember.address]),
    })).resolves.toEqual({ accepted: false, retryable: false });
    expect(oracle).toHaveBeenCalledTimes(3);
  });

  it.each<[string, SwmAgentGateRefreshResult, boolean]>([
    ['a healing unavailable authority is retryable', { kind: 'unavailable', reason: 'chain-access-policy-timeout', retryable: true }, true],
    ['a terminal unavailable authority is permanent', { kind: 'unavailable', reason: 'chain-participant-authority-invalid', retryable: false }, false],
    ['no roster at all is permanent', { kind: 'ungated' }, false],
  ])('%s', async (_label, fresh, retryable) => {
    const warn = vi.fn();
    await expect(retryAgentEnvelopeWithRefreshedGate({ ...base, logWarn: warn, oracle: async () => fresh }))
      .resolves.toEqual({ accepted: false, retryable });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
