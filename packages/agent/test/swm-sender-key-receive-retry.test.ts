import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKG_ONTOLOGY, TypedEventBus, computeGossipSigningPayload, contextGraphDataUri,
  contextGraphMetaUri, encodeGossipEnvelope, encodeSwmSenderKeyMessage,
  encryptSwmSenderKeyMessage, generateEd25519Keypair, ratchetSwmSenderChainKey,
  GOSSIP_ENVELOPE_VERSION, GOSSIP_TYPE_WORKSPACE_PUBLISH,
  computeSwmSenderKeyPackageAAD, encryptSwmSenderKeyPackage, generateWorkspaceRecipientEncryptionKey,
  PROTOCOL_SWM_SHARE_ACK, decodeSwmShareAck, SWM_SENDER_KEY_MESSAGE_GAP_LIMIT,
  computeSwmSenderKeyMessageAAD, computeSwmSenderKeySignaturePayload, ed25519Sign,
  type SwmSenderKeyMessageMsg,
} from '@origintrail-official/dkg-core';
import { SharedMemoryHandler } from '@origintrail-official/dkg-publisher';
import { encodeRootlessWorkspaceRequest, rootlessSharedMemoryGraphFromWire } from '../../publisher/test/_helpers/rootless-workspace.js';
import { DKGAgent } from '../src/index.js';
import { swmReceiverStateKey } from '../src/dkg-agent-swm-state.js';
import type { LocalSwmSenderKeyReceiveState } from '../src/dkg-agent-types.js';
import { createSwmAckQuorum } from '../src/swm/ack-quorum.js';
import { repeatedShareOutcome, withAppliedShare, SWM_SENDER_KEY_APPLIED_SHARE_LIMIT } from '../src/internal/swm-sender-key-applied-shares.js';
import * as receiveOwnership from '../src/internal/swm-sender-key-receive.js';

// Counts ratchet steps; the real function still runs.
vi.mock('@origintrail-official/dkg-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@origintrail-official/dkg-core')>();
  return { ...actual, ratchetSwmSenderChainKey: vi.fn(actual.ratchetSwmSenderChainKey) };
});

const CG = 'sender-key-retry';
const PEER = '12D3KooWSenderKeyReceiveRetry';
const CTX = { operationId: 'sender-key-retry', operationName: 'share' as const };

describe('Sender Key receive acceptance', () => {
  const agents: DKGAgent[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const agent of agents.splice(0)) await agent.store.close();
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function fixture() {
    const dataDir = await mkdtemp(join(tmpdir(), 'sender-key-retry-'));
    dirs.push(dataDir);
    const agent = await DKGAgent.create({ name: 'sender-key-retry', dataDir, chainAdapter: new MockChainAdapter() });
    agents.push(agent);
    const wallet = ethers.Wallet.createRandom();
    const signing = await generateEd25519Keypair();
    const chainKey = new Uint8Array(32).fill(37);
    const internals = agent as unknown as {
      swmSenderKeyStateLoaded: boolean;
      swmSenderKeyReceiveStates: Map<string, LocalSwmSenderKeyReceiveState>;
      node: object;
    };
    internals.swmSenderKeyStateLoaded = true;
    Object.defineProperty(internals.node, 'peerId', { value: { toString: () => PEER }, configurable: true });
    vi.spyOn(agent, 'resolveKaLifecycleAssetUalFromWorkspacePlaintext').mockResolvedValue(undefined);
    const key = swmReceiverStateKey(CG, undefined, wallet.address, 'epoch-retry');
    internals.swmSenderKeyReceiveStates.set(key, {
      contextGraphId: CG, senderAgentAddress: wallet.address, epochId: 'epoch-retry',
      membershipHash: 'sha256:retry-members', chainKey, nextMessageIndex: 0,
      senderSigningPublicKey: signing.publicKey, createdAtMs: Date.now(), skippedChainKeys: new Map(),
    });
    await agent.saveSwmSenderKeyState();
    await agent.store.insert([{
      subject: contextGraphDataUri(CG), predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
      object: `"${wallet.address}"`, graph: contextGraphMetaUri(CG),
    }]);
    const share = (asset: string, shareOperationId: string) => encodeRootlessWorkspaceRequest({
      contextGraphId: CG, publisherPeerId: PEER, timestampMs: Date.now(), shareOperationId,
      nquads: new TextEncoder().encode(`<${asset}> <http://schema.org/name> "retry secret" <${contextGraphDataUri(CG)}> .`),
    });
    const payload = share('urn:retry:asset', 'retry-share');
    const message = async (index: number, plaintext = payload, forged: { chainKey?: Uint8Array; signingKey?: Uint8Array } = {}) => {
      let at = chainKey;
      for (let i = 0; i < index; i++) at = ratchetSwmSenderChainKey(at);
      return (await encryptSwmSenderKeyMessage({
        chainKey: forged.chainKey ?? at, plaintext, senderSigningSecretKey: forged.signingKey ?? signing.secretKey,
        contextGraphId: CG, senderAgentAddress: wallet.address, epochId: 'epoch-retry',
        membershipHash: 'sha256:retry-members', messageIndex: index,
      })).message;
    };
    const wire = async (message: SwmSenderKeyMessageMsg) => {
      const payload = encodeSwmSenderKeyMessage(message);
      const timestamp = new Date().toISOString();
      return encodeGossipEnvelope({
        version: GOSSIP_ENVELOPE_VERSION, type: GOSSIP_TYPE_WORKSPACE_PUBLISH,
        contextGraphId: CG, payload, timestamp, agentAddress: wallet.address,
        signature: ethers.getBytes(await wallet.signMessage(computeGossipSigningPayload(
          GOSSIP_TYPE_WORKSPACE_PUBLISH, CG, timestamp, payload,
        ))),
      });
    };
    let refuseWrite = false;
    const handlerOptions: NonNullable<ConstructorParameters<typeof SharedMemoryHandler>[2]> = {
      localAgentAddresses: () => [wallet.address],
      workspaceSenderKeyReceiver: (msg, cg, ctx, apply) => agent.receiveWorkspacePayloadWithSenderKey(msg, cg, ctx, apply),
      resolveDurableRootAtomicCompanion: () => {
        if (refuseWrite) throw new Error('RFC-64 legacy SWM boundary retirement is in progress; retry promotion');
        return undefined;
      },
    };
    const handler = new SharedMemoryHandler(agent.store, new TypedEventBus(), handlerOptions);
    return {
      agent, message, wire, handler, share, payload, handlerOptions, wallet, signing,
      refuse: (value: boolean) => { refuseWrite = value; },
      state: () => internals.swmSenderKeyReceiveStates.get(key)!,
      statePath: agent.swmSenderKeyStatePath()!,
      reload: () => { internals.swmSenderKeyReceiveStates.clear(); internals.swmSenderKeyStateLoaded = false; },
    };
  }

  it.each(['legacy', 'receiver-precedence', 'missing'] as const)('preserves the %s provider configuration', async mode => {
    const f = await fixture();
    const legacy = vi.fn((message, contextGraphId, ctx) => f.agent.decryptWorkspacePayloadWithSenderKey(message, contextGraphId, ctx));
    const options = { ...f.handlerOptions,
      workspaceSenderKeyReceiver: mode === 'receiver-precedence' ? f.handlerOptions.workspaceSenderKeyReceiver : undefined,
      workspaceSenderKeyDecryptor: mode === 'missing' ? undefined : legacy,
    };
    const handler = new SharedMemoryHandler(f.agent.store, new TypedEventBus(), options);
    const outcome = await handler.handle(await f.wire(await f.message(0)), PEER);
    if (mode === 'missing') {
      expect(outcome).toMatchObject({ applied: false, retryable: true, reason: expect.stringContaining('no local Sender Key') });
      expect(f.state().nextMessageIndex).toBe(0);
    } else expect(outcome).toMatchObject({ applied: true });
    expect(legacy).toHaveBeenCalledTimes(mode === 'legacy' ? 1 : 0);
  });

  it('retries the same encrypted bytes after a temporary store refusal, then answers a further copy as done', async () => {
    const f = await fixture();
    const bytes = await f.wire(await f.message(5));
    f.refuse(true);
    const before = await readFile(f.statePath, 'utf8');
    const graph = rootlessSharedMemoryGraphFromWire(f.payload);
    await expect(f.handler.handle(bytes, PEER)).resolves.toMatchObject({ applied: false, retryable: true });
    expect(f.state().nextMessageIndex).toBe(6);
    expect([...f.state().skippedChainKeys.keys()]).toEqual([0, 1, 2, 3, 4, 5]);
    expect(await readFile(f.statePath, 'utf8')).not.toBe(before);
    await expect(f.agent.store.hasGraph(graph)).resolves.toBe(false);
    f.refuse(false);
    await expect(f.handler.handle(bytes, PEER)).resolves.toMatchObject({ applied: true });
    await expect(f.agent.store.hasGraph(graph)).resolves.toBe(true);
    expect(f.state().nextMessageIndex).toBe(6);
    await expect(f.handler.handle(bytes, PEER)).resolves.toMatchObject({ applied: true, insertedTriples: 0 });
  });

  it('answers a second copy of an applied share as done, on both ways in and without an error in the log', async () => {
    const f = await fixture();
    vi.spyOn(f.agent, 'getOrCreateSharedMemoryHandler').mockReturnValue(f.handler);
    const logs = (owner: object) => (owner as { log: Record<'debug' | 'info' | 'warn' | 'error', (...args: unknown[]) => void> }).log;
    const error = vi.spyOn(logs(f.handler), 'error'), debug = vi.spyOn(logs(f.agent), 'debug');
    const message = await f.message(3);
    const bytes = await f.wire(message);
    await expect(f.agent.handleSwmUpdate(bytes, PEER)).resolves.toEqual(new Uint8Array());
    const saved = await readFile(f.statePath, 'utf8');
    await expect(f.agent.handleSwmUpdate(bytes, PEER)).resolves.toEqual(new Uint8Array());
    // By gossip, in an envelope of its own.
    await expect(f.handler.handle(await f.wire(message), PEER)).resolves.toEqual({
      applied: true, cgId: CG, subGraphName: undefined, shareOperationId: 'retry-share', publisherPeerId: PEER, insertedTriples: 0,
    });
    expect(error).not.toHaveBeenCalled();
    expect(debug.mock.calls.filter(([, line]) => String(line).includes('already applied'))).toHaveLength(2);
    expect(await readFile(f.statePath, 'utf8')).toBe(saved);
    await expect(f.agent.decryptWorkspacePayloadWithSenderKey(message, CG, CTX)).rejects.toThrow('replay rejected for index 3');
  });

  it('refuses a different message under the index of an applied share, and logs it', async () => {
    const f = await fixture();
    const error = vi.spyOn((f.handler as unknown as { log: { error: (...args: unknown[]) => void } }).log, 'error');
    const first = await f.message(0);
    await expect(f.handler.handle(await f.wire(first), PEER)).resolves.toMatchObject({ applied: true });
    const other = await f.message(0, f.share('urn:retry:other', 'other-share'));
    const damaged = { ...first, ciphertext: first.ciphertext.map((byte, at) => (at === 0 ? byte ^ 1 : byte)) };
    for (const message of [other, damaged]) {
      await expect(f.handler.handle(await f.wire(message), PEER)).resolves.toMatchObject({
        applied: false, retryable: true, reason: 'Sender Key replay rejected for index 0',
      });
    }
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('ends the repeats of a sender that missed the first answer', async () => {
    const receiver = await fixture(), sender = (await fixture()).agent;
    vi.spyOn(receiver.agent, 'getOrCreateSharedMemoryHandler').mockReturnValue(receiver.handler);
    const payload = await receiver.wire(await receiver.message(0));
    await receiver.agent.handleSwmUpdate(payload, PEER); // The answer is lost.
    const sendReliable = vi.fn(async (_peer: string, _protocol: string, data: Uint8Array) => ({
      delivered: true, attempts: 1, messageId: 'repeat', response: await receiver.agent.handleSwmUpdate(data, PEER),
    }));
    Object.defineProperty(sender, 'messenger', { value: { sendReliable }, configurable: true });
    vi.spyOn(sender, 'isPeerDialable').mockResolvedValue(true);
    let repeat: Promise<void> | undefined;
    const quorum = createSwmAckQuorum({ substrateTopUp: args => { repeat = sender.invokeSwmSubstrateTopUpForTests(args); } });
    Object.defineProperty(sender, 'swmAckQuorum', { value: quorum, configurable: true });
    quorum.track({
      shareOperationId: 'retry-share', cgId: CG, expectedMembers: ['member'], payload, watchdogMs: 0, enumerationSource: 'agent-roster',
    });
    for (let tick = 0; tick < 3; tick++) { quorum.tick(); await repeat; }
    expect(sendReliable).toHaveBeenCalledTimes(1);
    expect(quorum.stats()).toMatchObject({ completed: 1, pending: 0 });
  });

  it('remembers a bounded number of applied shares and gives up the oldest', async () => {
    const f = await fixture();
    const base = await f.message(0);
    const at = (messageIndex: number) => ({ ...base, messageIndex });
    let shares: ReturnType<typeof withAppliedShare>;
    for (let index = 0; index <= SWM_SENDER_KEY_APPLIED_SHARE_LIMIT; index++) {
      shares = withAppliedShare(shares, at(index), { applied: true, shareOperationId: `share-${index}`, publisherPeerId: PEER });
    }
    expect(shares!.size).toBe(SWM_SENDER_KEY_APPLIED_SHARE_LIMIT);
    expect(repeatedShareOutcome(shares, at(0))).toBeUndefined();
    expect(repeatedShareOutcome(shares, at(1))).toMatchObject({ applied: true, shareOperationId: 'share-1' });
  });


  const accepted = async () => ({ applied: true as const });
  const transient = async () => ({ applied: false as const, retryable: true, reason: 'try later' });
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }

  it.each([
    ['context', 'does not match envelope'],
    ['epoch', 'No local Sender Key state'],
    ['membership', 'membership hash mismatch'],
    ['address', 'invalid address'],
  ] as const)('rejects invalid %s before application or persistent state mutation', async (mode, reason) => {
    const f = await fixture();
    const message = await f.message(0);
    if (mode === 'context') message.contextGraphId = 'other-context';
    if (mode === 'epoch') message.epochId = 'unknown-epoch';
    if (mode === 'membership') message.membershipHash = 'sha256:other-members';
    if (mode === 'address') message.senderAgentAddress = 'not-an-address';
    const before = await readFile(f.statePath, 'utf8');
    const state = f.state();
    const apply = vi.fn(accepted);
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, apply)).rejects.toThrow(reason);
    expect(apply).not.toHaveBeenCalled();
    expect(f.state()).toBe(state);
    expect(f.state().nextMessageIndex).toBe(0);
    expect(f.state().skippedChainKeys.size).toBe(0);
    expect(await readFile(f.statePath, 'utf8')).toBe(before);
    // Failure releases the keyed owner; a valid retry still applies and persists.
    await f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(0), CG, CTX, apply);
    expect(apply).toHaveBeenCalledTimes(1);
    f.reload();
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(0), CG, CTX, accepted)).rejects.toThrow('replay rejected');
  });

  it('rejects a stale persistence candidate without overwriting accepted replay protection', async () => {
    const f = await fixture();
    const previous = f.state();
    await f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(0), CG, CTX, accepted);
    const before = await readFile(f.statePath, 'utf8');
    const current = f.state();
    await expect(f.agent.saveSwmSenderKeyState({
      key: swmReceiverStateKey(CG, undefined, f.wallet.address, 'epoch-retry'),
      previous, next: { ...previous, skippedChainKeys: new Map(previous.skippedChainKeys) },
    })).rejects.toThrow('Sender Key receive state changed before acceptance');
    expect(f.state()).toBe(current);
    expect(await readFile(f.statePath, 'utf8')).toBe(before);
    await f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(1), CG, CTX, accepted);
    f.reload();
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(0), CG, CTX, accepted)).rejects.toThrow('replay rejected');
    expect(f.state().nextMessageIndex).toBe(2);
  });

  it('serializes a valid package installation behind payload application and persistence', async () => {
    const f = await fixture();
    const recipient = ethers.Wallet.createRandom();
    const recipientKey = generateWorkspaceRecipientEncryptionKey(`did:dkg:agent:${recipient.address}`, 'recipient-key');
    vi.spyOn(f.agent, 'hasLocalAgent').mockReturnValue(true);
    vi.spyOn(f.agent, 'getLocalWorkspaceRecipientPrivateKeys').mockReturnValue([recipientKey]);
    vi.spyOn(f.agent, 'resolveContextGraphAgentGateAuthority').mockResolvedValue({
      kind: 'available', agentAddresses: [f.wallet.address, recipient.address],
    });
    vi.spyOn(f.agent, 'resolveSwmAllowedPeersForCurrentAuthority').mockResolvedValue(null);
    const pkg = await encryptSwmSenderKeyPackage({
      contextGraphId: CG, senderAgentAddress: f.wallet.address, epochId: 'epoch-retry',
      membershipHash: 'sha256:retry-members', recipientAgentAddress: recipient.address,
      recipientKeyId: recipientKey.recipientKeyId, createdAtMs: Date.now(), initialMessageIndex: 1,
      chainKey: ratchetSwmSenderChainKey(f.state().chainKey), senderSigningPublicKey: f.signing.publicKey,
      recipientPublicKey: recipientKey.publicKeyBytes!,
    });
    pkg.signature = ethers.getBytes(await f.wallet.signMessage(computeSwmSenderKeyPackageAAD(pkg)));
    const entered = deferred(), release = deferred(), packageQueued = deferred();
    const order: string[] = [];
    const save = f.agent.saveSwmSenderKeyState.bind(f.agent);
    vi.spyOn(f.agent, 'saveSwmSenderKeyState').mockImplementation(async (...args) => {
      await save(...args);
      order.push(args[0] ? 'payload persisted' : 'package persisted');
    });
    const message = await f.message(0);
    const receive = f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, async () => {
      entered.resolve(); await release.promise; order.push('payload applied'); return { applied: true };
    });
    await entered.promise;
    // Observe entry to the real lock without replacing its ownership or queue.
    const lock = receiveOwnership.withSwmSenderKeyReceiveLock;
    vi.spyOn(receiveOwnership, 'withSwmSenderKeyReceiveLock').mockImplementation((...args) => {
      const pending = lock(...args); packageQueued.resolve(); return pending;
    });
    const before = await readFile(f.statePath, 'utf8');
    const install = f.agent.acceptSwmSenderKeyPackage(pkg, PEER, CTX);
    try {
      await Promise.race([
        packageQueued.promise,
        install.then(() => { throw new Error('package replaced receive state before ownership released'); }),
      ]);
      expect(order).toEqual([]);
      expect(f.state().nextMessageIndex).toBe(0);
      expect(await readFile(f.statePath, 'utf8')).toBe(before);
    } finally {
      release.resolve();
      await Promise.all([receive, install]);
    }
    expect(order).toEqual(['payload applied', 'payload persisted', 'package persisted']);
    f.reload();
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, accepted)).rejects.toThrow('replay rejected');
    expect(f.state().nextMessageIndex).toBe(1);
    expect([...f.state().chainKey]).toEqual([...ratchetSwmSenderChainKey(new Uint8Array(32).fill(37))]);
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(1), CG, CTX, accepted))
      .resolves.toMatchObject({ applied: true });
    f.reload();
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(1), CG, CTX, accepted)).rejects.toThrow('replay rejected');
    expect(f.state().nextMessageIndex).toBe(2);
  });

  it.each([0, 4])('invalid authentication at index %i cannot consume or derive live keys', async index => {
    const f = await fixture();
    const valid = await f.message(index);
    const invalid = { ...valid, ciphertext: new Uint8Array(valid.ciphertext) };
    invalid.ciphertext[0] ^= 1;
    const before = await readFile(f.statePath, 'utf8');
    const apply = vi.fn(accepted);
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(invalid, CG, CTX, apply)).rejects.toThrow();
    expect(apply).not.toHaveBeenCalled();
    expect(f.state().nextMessageIndex).toBe(0);
    expect(f.state().skippedChainKeys.size).toBe(0);
    expect(await readFile(f.statePath, 'utf8')).toBe(before);
    expect([...await f.agent.decryptWorkspacePayloadWithSenderKey(valid, CG, CTX)]).toEqual([...f.payload]);
    expect(f.state().nextMessageIndex).toBe(index + 1);
  });

  it('invalid authentication cannot burn an out-of-order key', async () => {
    const f = await fixture();
    await f.agent.decryptWorkspacePayloadWithSenderKey(await f.message(3), CG, CTX);
    const first = await f.message(1);
    const invalid = { ...first, ciphertext: new Uint8Array(first.ciphertext) };
    invalid.ciphertext[0] ^= 1;
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(invalid, CG, CTX, accepted)).rejects.toThrow();
    expect(f.state().skippedChainKeys.has(1)).toBe(true);
    await f.agent.receiveWorkspacePayloadWithSenderKey(first, CG, CTX, transient);
    expect(f.state().skippedChainKeys.has(1)).toBe(true);
    await f.agent.receiveWorkspacePayloadWithSenderKey(first, CG, CTX, accepted);
    expect(f.state().skippedChainKeys.has(1)).toBe(false);
    expect(f.state().nextMessageIndex).toBe(4);
  });

  it('serializes overlapping receives through application without rewinding the epoch', async () => {
    const f = await fixture();
    const entered = deferred(), release = deferred();
    const high = f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(3), CG, CTX, async () => {
      entered.resolve(); await release.promise; return accepted();
    });
    await entered.promise;
    const applyLow = vi.fn(accepted);
    const low = f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(1), CG, CTX, applyLow);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(applyLow).not.toHaveBeenCalled();
    } finally { release.resolve(); await Promise.all([high, low]); }
    expect(f.state().nextMessageIndex).toBe(4);
    expect([...f.state().skippedChainKeys.keys()]).toEqual([0, 2]);
  });

  it('keeps a message retryable when saving its accepted position fails', async () => {
    const f = await fixture();
    const message = await f.message(0);
    const before = await readFile(f.statePath);
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, async () => {
      await rm(f.statePath); await mkdir(f.statePath); return accepted();
    })).rejects.toThrow();
    expect(f.state().nextMessageIndex).toBe(0);
    await rm(f.statePath, { recursive: true });
    await f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, accepted);
    expect(f.state().nextMessageIndex).toBe(1);
    expect(await readFile(f.statePath)).not.toEqual(before);
  });

  it('does not acknowledge applied bytes until receive-state persistence recovers', async () => {
    const f = await fixture();
    const receiver = '12D3KooWSenderKeyPersistenceReceiver';
    const internals = f.agent as unknown as { node: object };
    Object.defineProperty(internals.node, 'peerId', { value: receiver, configurable: true });
    const sendToPeer = vi.fn<DKGAgent['messenger']['sendToPeer']>().mockResolvedValue(new Uint8Array());
    Object.defineProperty(f.agent, 'messenger', { value: { sendToPeer }, configurable: true });
    vi.spyOn(f.agent, 'getOrCreateSharedMemoryHandler').mockReturnValue(f.handler);
    const handle = vi.spyOn(f.handler, 'handle'); // Keep real decode, validation and application.
    const ack = vi.spyOn(f.agent, 'maybeEmitSwmShareAck');
    const graph = rootlessSharedMemoryGraphFromWire(f.payload);
    const bytes = await f.wire(await f.message(0));
    const save = f.agent.saveSwmSenderKeyState.bind(f.agent);
    let failPersistence = true;
    vi.spyOn(f.agent, 'saveSwmSenderKeyState').mockImplementation(async receive => {
      if (receive && failPersistence) {
        // Fault the real filesystem write only after the payload reached storage.
        await expect(f.agent.store.hasGraph(graph)).resolves.toBe(true);
        await rm(f.statePath); await mkdir(f.statePath);
      }
      return save(receive);
    });
    await expect(f.agent.handleSwmUpdate(bytes, PEER)).resolves.toEqual(new Uint8Array([0x02]));
    await expect(handle.mock.results[0].value).resolves.toMatchObject({
      applied: false, retryable: true, cgId: CG, shareOperationId: 'retry-share', publisherPeerId: PEER,
    });
    expect(f.state().nextMessageIndex).toBe(0);
    expect(ack).not.toHaveBeenCalled();
    expect(sendToPeer).not.toHaveBeenCalled();
    await expect(f.agent.store.hasGraph(graph)).resolves.toBe(true);

    failPersistence = false;
    await rm(f.statePath, { recursive: true });
    await expect(f.agent.handleSwmUpdate(bytes, PEER)).resolves.toEqual(new Uint8Array());
    await expect(handle.mock.results[1].value).resolves.toMatchObject({ applied: true });
    expect(f.state().nextMessageIndex).toBe(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(sendToPeer).toHaveBeenCalledExactlyOnceWith(PEER, PROTOCOL_SWM_SHARE_ACK, expect.any(Uint8Array), expect.any(Object));
    expect(decodeSwmShareAck(sendToPeer.mock.calls[0][2])).toMatchObject({ shareOperationId: 'retry-share', ackPeerId: receiver });
    f.reload();
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(0), CG, CTX, accepted)).rejects.toThrow('replay rejected');
  });

  it('restores refused messages after reload and preserves accepted replay protection', async () => {
    const f = await fixture();
    const message = await f.message(2);
    await f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, transient);
    f.reload();
    await f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, accepted);
    f.reload();
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, accepted)).rejects.toThrow('replay rejected');
    expect(f.state().nextMessageIndex).toBe(3);
  });

  it('lets a queued duplicate retry when its owner throws while applying', async () => {
    const f = await fixture();
    const message = await f.message(0);
    const entered = deferred(), release = deferred();
    const first = f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, async () => {
      entered.resolve(); await release.promise; throw new Error('apply interrupted');
    }).catch(error => error);
    await entered.promise;
    const waiting = f.agent.receiveWorkspacePayloadWithSenderKey(message, CG, CTX, accepted);
    release.resolve();
    expect((await first).message).toBe('apply interrupted');
    expect(await waiting).toMatchObject({ applied: true });
    expect(f.state().nextMessageIndex).toBe(1);
  });

  const indexes = (from: number, until: number) => Array.from({ length: until - from }, (_, i) => from + i);
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const receive = async (f: Fixture, index: number, apply: Parameters<DKGAgent['receiveWorkspacePayloadWithSenderKey']>[3] = accepted) =>
    f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(index), CG, CTX, apply);
  const expectReplay = async (f: Fixture, index: number) => {
    const apply = vi.fn(accepted);
    await expect(receive(f, index, apply)).rejects.toThrow(`replay rejected for index ${index}`);
    expect(apply).not.toHaveBeenCalled();
  };

  it('applies a share that follows more than 64 missed ones, and the shares after it', async () => {
    const f = await fixture();
    const graph = rootlessSharedMemoryGraphFromWire(f.payload);
    await expect(f.handler.handle(await f.wire(await f.message(500)), PEER)).resolves.toMatchObject({ applied: true });
    await expect(f.agent.store.hasGraph(graph)).resolves.toBe(true);
    expect(f.state().nextMessageIndex).toBe(501);
    await expect(f.handler.handle(await f.wire(await f.message(501)), PEER)).resolves.toMatchObject({ applied: true });
    f.reload();
    await expect(f.handler.handle(await f.wire(await f.message(502)), PEER)).resolves.toMatchObject({ applied: true });
    expect(f.state().nextMessageIndex).toBe(503);
  });

  it('saves every key of a gap of 64 and only the newest 64 of a longer one', async () => {
    const f = await fixture();
    const saved = async () => (JSON.parse(await readFile(f.statePath, 'utf8')) as {
      receive: Array<{ skippedChainKeys: Array<{ index: number }> }>;
    }).receive[0];
    await receive(f, 64);
    expect([...f.state().skippedChainKeys.keys()]).toEqual(indexes(0, 64));
    const format = Object.keys(await saved());
    await receive(f, 500);
    expect(f.state().nextMessageIndex).toBe(501);
    expect([...f.state().skippedChainKeys.keys()]).toEqual(indexes(436, 500));
    expect((await saved()).skippedChainKeys.map(({ index }) => index)).toEqual(indexes(436, 500));
    expect(Object.keys(await saved())).toEqual(format);
  });

  it('recovers the data of every missed share replayed in order after a newer live one, each once', async () => {
    const f = await fixture();
    const missed = await Promise.all(indexes(0, 100).map(async (index) => {
      const asset = `urn:missed:${index}`;
      const plaintext = f.share(asset, `missed-${index}`);
      return { asset, graph: rootlessSharedMemoryGraphFromWire(plaintext), bytes: await f.wire(await f.message(index, plaintext)) };
    }));
    const stored = async ({ asset, graph }: { asset: string; graph: string }) =>
      f.agent.store.query(`ASK { GRAPH <${graph}> { <${asset}> <http://schema.org/name> "retry secret" } }`);
    const replay = (bytes: Uint8Array) => f.handler.handle(bytes, PEER, undefined, { trustedReplay: true });
    await expect(f.handler.handle(await f.wire(await f.message(100)), PEER)).resolves.toMatchObject({ applied: true });
    for (const share of missed) {
      await expect(stored(share)).resolves.toMatchObject({ value: false });
      await expect(replay(share.bytes)).resolves.toMatchObject({ applied: true });
      await expect(stored(share)).resolves.toMatchObject({ value: true });
    }
    for (const { bytes } of missed) {
      await expect(replay(bytes)).resolves.toMatchObject({ applied: true, insertedTriples: 0 });
    }
    expect(f.state().nextMessageIndex).toBe(101);
    expect(f.state().skippedChainKeys.size).toBe(0);
    expect(f.state().skippedRuns).toEqual([]);
  });

  it('opens the messages of a long gap in any order, each once, also after a second long gap', async () => {
    const f = await fixture();
    await receive(f, 500);
    await receive(f, 2_000);
    const late = [300, 0, 435, 301, 499, 299, 1, 501, 1_000, 1_999];
    for (const index of late) {
      await receive(f, index, transient);
      const forged = await f.message(index, f.payload, { signingKey: (await generateEd25519Keypair()).secretKey });
      await expect(f.agent.receiveWorkspacePayloadWithSenderKey(forged, CG, CTX, accepted)).rejects.toThrow('Invalid Sender Key epoch signature');
      await expect(receive(f, index)).resolves.toMatchObject({ applied: true });
      await expectReplay(f, index);
    }
    for (const index of [...late, 500, 2_000]) await expectReplay(f, index);
    expect(f.state().nextMessageIndex).toBe(2_001);
  });

  it('keeps at most 64 runs of missed messages and gives up the oldest', async () => {
    const f = await fixture();
    await receive(f, 200);
    for (const index of indexes(0, 70)) await receive(f, 2 * index + 1);
    expect(f.state().skippedRuns).toHaveLength(64);
    // 12 and 14 are too old for a saved key: 12 was in the last run given up, 14 is in the oldest one kept.
    for (const index of [0, 12]) await expectReplay(f, index);
    expect(f.state().skippedChainKeys.has(14)).toBe(false);
    await expect(receive(f, 14)).resolves.toMatchObject({ applied: true });
    await expectReplay(f, 14);
    await expect(receive(f, 138)).resolves.toMatchObject({ applied: true });
    await expect(receive(f, 150)).resolves.toMatchObject({ applied: true });
  });

  it('opens only the saved keys of a long gap after a restart, and nothing twice', async () => {
    const f = await fixture();
    await receive(f, 500);
    await receive(f, 10);
    await receive(f, 499);
    f.reload();
    for (const index of [0, 10, 435, 499, 500]) await expectReplay(f, index);
    await expect(receive(f, 436)).resolves.toMatchObject({ applied: true });
    f.reload();
    await expectReplay(f, 436);
    expect(f.state().nextMessageIndex).toBe(501);
  });

  const interrupted = async (): Promise<never> => { throw new Error('apply interrupted'); };
  it.each([['a temporary refusal', transient], ['an interrupted write', interrupted]] as const)(
    'saves the key of a late message after %s if there is room, so it opens after a restart', async (_name, fail) => {
      const f = await fixture();
      await receive(f, 500);
      // Full: the newest 64 keys stay and the late one is only in memory.
      await receive(f, 10, fail).catch(() => undefined);
      expect([...f.state().skippedChainKeys.keys()]).toEqual(indexes(436, 500));
      await receive(f, 499);
      await receive(f, 10, fail).catch(() => undefined);
      f.reload();
      await expectReplay(f, 9);
      await expect(receive(f, 10)).resolves.toMatchObject({ applied: true });
      await expectReplay(f, 10);
      f.reload();
      await expectReplay(f, 10);
    },
  );

  it('keeps a late message and its neighbours readable when saving its accepted position fails', async () => {
    const f = await fixture();
    await receive(f, 500);
    const state = f.state();
    await expect(receive(f, 10, async () => {
      await rm(f.statePath); await mkdir(f.statePath); return accepted();
    })).rejects.toThrow();
    expect(f.state()).toBe(state);
    expect(f.state().skippedRuns).toMatchObject([{ from: 0, until: 500 }]);
    await rm(f.statePath, { recursive: true });
    for (const index of [10, 9, 11]) await expect(receive(f, index)).resolves.toMatchObject({ applied: true });
    for (const index of [10, 9, 11]) await expectReplay(f, index);
  });

  it('uses a late message up when its payload is refused for good, and keeps its neighbours', async () => {
    const f = await fixture();
    await receive(f, 500);
    const terminal = async () => ({ applied: false as const, retryable: false, reason: 'not valid' });
    await expect(receive(f, 10, terminal)).resolves.toMatchObject({ applied: false, retryable: false });
    await expectReplay(f, 10);
    for (const index of [9, 11]) await expect(receive(f, index)).resolves.toMatchObject({ applied: true });
  });

  it('keeps a late message readable when its write is interrupted', async () => {
    const f = await fixture();
    await receive(f, 500);
    await expect(receive(f, 10, interrupted)).rejects.toThrow('apply interrupted');
    for (const index of [10, 9, 11]) await expect(receive(f, index)).resolves.toMatchObject({ applied: true });
    await expectReplay(f, 10);
  });

  it('accepts a gap at the limit and refuses a longer one without changing the state, from any position', async () => {
    const f = await fixture();
    for (const position of [0, SWM_SENDER_KEY_MESSAGE_GAP_LIMIT + 1]) {
      const state = f.state();
      const before = await readFile(f.statePath, 'utf8');
      const apply = vi.fn(accepted);
      expect(state.nextMessageIndex).toBe(position);
      const tooFar = await f.message(position + SWM_SENDER_KEY_MESSAGE_GAP_LIMIT + 1);
      vi.mocked(ratchetSwmSenderChainKey).mockClear();
      await expect(f.agent.receiveWorkspacePayloadWithSenderKey(tooFar, CG, CTX, apply))
        .rejects.toThrow(`Sender Key message gap ${SWM_SENDER_KEY_MESSAGE_GAP_LIMIT + 1} exceeds the limit of ${SWM_SENDER_KEY_MESSAGE_GAP_LIMIT}`);
      expect(ratchetSwmSenderChainKey).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(f.state()).toBe(state);
      expect(await readFile(f.statePath, 'utf8')).toBe(before);
      await receive(f, position + SWM_SENDER_KEY_MESSAGE_GAP_LIMIT, apply);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(f.state().nextMessageIndex).toBe(position + SWM_SENDER_KEY_MESSAGE_GAP_LIMIT + 1);
      expect(f.state().skippedChainKeys.size).toBe(64);
    }
  });

  const offChain = new Uint8Array(32).fill(1);
  const byAnotherSigner = async (f: Fixture, index: number) =>
    f.message(index, f.payload, { signingKey: (await generateEd25519Keypair()).secretKey });
  const movedFromStart = async (f: Fixture, index: number) => ({ ...await f.message(0), messageIndex: index });
  const signedOffChain = async (f: Fixture, index: number) => f.message(index, f.payload, { chainKey: offChain });
  const signedWithDamage = async (f: Fixture, index: number) => {
    const message = await f.message(index);
    const ciphertext = message.ciphertext.map((byte, at) => (at === 0 ? byte ^ 1 : byte));
    const senderKeySignature = await ed25519Sign(computeSwmSenderKeySignaturePayload(
      computeSwmSenderKeyMessageAAD(message), message.aadHash, ciphertext,
    ), f.signing.secretKey);
    return { ...message, ciphertext, senderKeySignature };
  };

  // Only the epoch's sender may cause ratchet work, so the rejection has to come before the first step.
  it.each([
    { name: 'another signer, short gap', index: 4, forge: byAnotherSigner, reason: 'Invalid Sender Key epoch signature', steps: 0 },
    { name: 'another signer, long gap', index: 500, forge: byAnotherSigner, reason: 'Invalid Sender Key epoch signature', steps: 0 },
    { name: 'a genuine message moved to a later index', index: 500, forge: movedFromStart, reason: 'AAD hash mismatch', steps: 0 },
    { name: 'a signed message off the chain', index: 500, forge: signedOffChain, reason: 'nonce does not match ratchet state', steps: 500 },
    { name: 'a signed message with a damaged ciphertext', index: 500, forge: signedWithDamage, reason: 'operation-specific reason', steps: 500 },
  ])('leaves the state unchanged after $name', async ({ index, forge, reason, steps }) => {
    const f = await fixture();
    const invalid: SwmSenderKeyMessageMsg = await forge(f, index);
    const state = f.state();
    const before = await readFile(f.statePath, 'utf8');
    const apply = vi.fn(accepted);
    vi.mocked(ratchetSwmSenderChainKey).mockClear();
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(invalid, CG, CTX, apply)).rejects.toThrow(reason);
    expect(ratchetSwmSenderChainKey).toHaveBeenCalledTimes(steps);
    expect(apply).not.toHaveBeenCalled();
    expect(f.state()).toBe(state);
    expect(f.state().nextMessageIndex).toBe(0);
    expect(f.state().skippedChainKeys.size).toBe(0);
    expect(await readFile(f.statePath, 'utf8')).toBe(before);
    await receive(f, index, apply);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(f.state().nextMessageIndex).toBe(index + 1);
  });

  it('does no ratchet work for a forged message inside a gap', async () => {
    const f = await fixture();
    await receive(f, 500);
    const forged = await byAnotherSigner(f, 400);
    const state = f.state();
    vi.mocked(ratchetSwmSenderChainKey).mockClear();
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(forged, CG, CTX, accepted)).rejects.toThrow('Invalid Sender Key epoch signature');
    expect(ratchetSwmSenderChainKey).not.toHaveBeenCalled();
    expect(f.state()).toBe(state);
  });

  it('retries a share refused for a temporary reason after a long gap, then rejects replay', async () => {
    const f = await fixture();
    const bytes = await f.wire(await f.message(500));
    f.refuse(true);
    await expect(f.handler.handle(bytes, PEER)).resolves.toMatchObject({ applied: false, retryable: true });
    expect(f.state().nextMessageIndex).toBe(501);
    expect(f.state().skippedChainKeys.size).toBe(64);
    expect(f.state().skippedChainKeys.has(500)).toBe(true);
    f.reload(); f.refuse(false);
    await expect(f.handler.handle(bytes, PEER)).resolves.toMatchObject({ applied: true });
    f.reload();
    await expect(f.handler.handle(bytes, PEER)).resolves.toMatchObject({
      applied: false, reason: expect.stringContaining('replay rejected'),
    });
  });

  it('holds earlier messages of the sender while a share after a long gap is applied', async () => {
    const f = await fixture();
    const entered = deferred(), release = deferred();
    const high = f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(500), CG, CTX, async () => {
      entered.resolve(); await release.promise; return accepted();
    });
    await Promise.race([entered.promise, high]);
    const applyLow = vi.fn(accepted);
    // Two copies of message 10: whichever is first in the queue opens it.
    const low = [450, 10, 10].map((index) => receive(f, index, applyLow).then(() => 'applied', (error: Error) => error.message));
    try {
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(applyLow).not.toHaveBeenCalled();
      expect(f.state().nextMessageIndex).toBe(0);
    } finally { release.resolve(); await Promise.all([high, ...low]); }
    expect(applyLow).toHaveBeenCalledTimes(2);
    expect((await Promise.all(low)).sort()).toEqual(['Sender Key replay rejected for index 10', 'applied', 'applied']);
    expect(f.state().nextMessageIndex).toBe(501);
    expect([...f.state().skippedChainKeys.keys()]).toEqual(indexes(436, 500).filter((index) => index !== 450));
  });

  it('advances past more than 64 authenticated terminal payload rejections', async () => {
    const f = await fixture();
    const invalidPayload = encodeRootlessWorkspaceRequest({
      contextGraphId: 'different-graph', publisherPeerId: PEER, timestampMs: Date.now(),
      shareOperationId: 'terminal-rejection', nquads: new Uint8Array(),
    });
    for (let index = 0; index < 65; index++) {
      const bytes = await f.wire(await f.message(index, invalidPayload));
      await expect(f.handler.handle(bytes, PEER)).resolves.toMatchObject({ applied: false, retryable: false,
        reason: expect.stringContaining('does not match envelope') });
    }
    expect(f.state().nextMessageIndex).toBe(65);
    f.reload();
    await expect(f.handler.handle(await f.wire(await f.message(65)), PEER)).resolves.toMatchObject({ applied: true });
    expect(f.state().nextMessageIndex).toBe(66);
  });

  it('recovers after more than 64 transient refusals with a bounded persisted retry window', async () => {
    const f = await fixture();
    f.refuse(true);
    for (let index = 0; index < 129; index++) {
      await expect(f.handler.handle(await f.wire(await f.message(index)), PEER))
        .resolves.toMatchObject({ applied: false, retryable: true, reason: expect.stringContaining('legacy SWM boundary retirement') });
    }
    expect(f.state().nextMessageIndex).toBe(129);
    expect(f.state().skippedChainKeys.size).toBe(64);
    expect(f.state().skippedChainKeys.has(0)).toBe(false);
    f.reload(); f.refuse(false);
    await expect(f.handler.handle(await f.wire(await f.message(129)), PEER)).resolves.toMatchObject({ applied: true });
    expect(f.state().nextMessageIndex).toBe(130);
    const retained = await f.message(128);
    const invalid = { ...retained, ciphertext: new Uint8Array(retained.ciphertext) };
    invalid.ciphertext[0] ^= 1;
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(invalid, CG, CTX, accepted)).rejects.toThrow();
    expect(f.state().skippedChainKeys.has(128)).toBe(true);
    await expect(f.handler.handle(await f.wire(retained), PEER)).resolves.toMatchObject({ applied: true });
    expect(f.state().skippedChainKeys.has(128)).toBe(false);
    f.reload();
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(retained, CG, CTX, accepted)).rejects.toThrow('replay rejected');
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(0), CG, CTX, accepted)).rejects.toThrow('replay rejected');
  });

});
