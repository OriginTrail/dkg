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
import * as receiveOwnership from '../src/internal/swm-sender-key-receive.js';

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
    const payload = encodeRootlessWorkspaceRequest({
      contextGraphId: CG, publisherPeerId: PEER, timestampMs: Date.now(), shareOperationId: 'retry-share',
      nquads: new TextEncoder().encode(`<urn:retry:asset> <http://schema.org/name> "retry secret" <${contextGraphDataUri(CG)}> .`),
    });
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
      agent, message, wire, handler, payload, handlerOptions, wallet, signing,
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

  it('retries the same encrypted bytes after a temporary store refusal, then rejects replay', async () => {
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
    await expect(f.handler.handle(bytes, PEER)).resolves.toMatchObject({
      applied: false, reason: expect.stringContaining('replay rejected'),
    });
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

  it('keeps every key of a gap of 64 and only the newest 64 of a longer one', async () => {
    const f = await fixture();
    await f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(64), CG, CTX, accepted);
    expect([...f.state().skippedChainKeys.keys()]).toEqual(Array.from({ length: 64 }, (_, i) => i));
    await f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(500), CG, CTX, accepted);
    expect(f.state().nextMessageIndex).toBe(501);
    expect([...f.state().skippedChainKeys.keys()]).toEqual(Array.from({ length: 64 }, (_, i) => 436 + i));
  });

  it('opens each missed message once after a long gap and never one older than the kept keys', async () => {
    const f = await fixture();
    await f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(500), CG, CTX, accepted);
    const apply = vi.fn(accepted);
    const refusedAsReplay = async (index: number) => expect(
      f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(index), CG, CTX, apply),
    ).rejects.toThrow(`replay rejected for index ${index}`);
    for (const index of [0, 435, 500]) await refusedAsReplay(index);
    expect(apply).not.toHaveBeenCalled();
    for (const index of [499, 436]) await f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(index), CG, CTX, apply);
    expect(apply).toHaveBeenCalledTimes(2);
    f.reload();
    for (const index of [0, 435, 436, 499, 500]) await refusedAsReplay(index);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(f.state().nextMessageIndex).toBe(501);
  });

  it('accepts a gap at the limit and refuses a longer one without changing the state', async () => {
    const f = await fixture();
    const state = f.state();
    const before = await readFile(f.statePath, 'utf8');
    const apply = vi.fn(accepted);
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(SWM_SENDER_KEY_MESSAGE_GAP_LIMIT + 1), CG, CTX, apply))
      .rejects.toThrow(`Sender Key message gap ${SWM_SENDER_KEY_MESSAGE_GAP_LIMIT + 1} exceeds the limit of ${SWM_SENDER_KEY_MESSAGE_GAP_LIMIT}`);
    expect(apply).not.toHaveBeenCalled();
    expect(f.state()).toBe(state);
    expect(await readFile(f.statePath, 'utf8')).toBe(before);
    await f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(SWM_SENDER_KEY_MESSAGE_GAP_LIMIT), CG, CTX, apply);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(f.state().nextMessageIndex).toBe(SWM_SENDER_KEY_MESSAGE_GAP_LIMIT + 1);
    expect(f.state().skippedChainKeys.size).toBe(64);
  });

  // The first two forgeries also carry a chain key of their own. Only a check
  // made before the ratchet reports the signature instead of the nonce.
  it.each([
    ['another signer, short gap', 4, 'Invalid Sender Key epoch signature'],
    ['another signer, long gap', 500, 'Invalid Sender Key epoch signature'],
    ['a genuine message moved to a later index', 500, 'AAD hash mismatch'],
    ['a signed message off the chain', 500, 'nonce does not match ratchet state'],
    ['a signed message with a damaged ciphertext', 500, 'operation-specific reason'],
  ] as const)('leaves the state unchanged after %s', async (mode, index, reason) => {
    const f = await fixture();
    const valid = await f.message(index);
    let invalid: SwmSenderKeyMessageMsg = { ...valid, ciphertext: new Uint8Array(valid.ciphertext) };
    if (mode.startsWith('another signer')) {
      invalid = await f.message(index, f.payload, {
        chainKey: new Uint8Array(32).fill(1), signingKey: (await generateEd25519Keypair()).secretKey,
      });
    } else if (mode.startsWith('a genuine message')) {
      invalid = { ...await f.message(0), messageIndex: index };
    } else if (mode.endsWith('off the chain')) {
      invalid = await f.message(index, f.payload, { chainKey: new Uint8Array(32).fill(1) });
    } else {
      invalid.ciphertext[0] ^= 1;
      invalid.senderKeySignature = await ed25519Sign(computeSwmSenderKeySignaturePayload(
        computeSwmSenderKeyMessageAAD(invalid), invalid.aadHash, invalid.ciphertext,
      ), f.signing.secretKey);
    }
    const state = f.state();
    const before = await readFile(f.statePath, 'utf8');
    const apply = vi.fn(accepted);
    await expect(f.agent.receiveWorkspacePayloadWithSenderKey(invalid, CG, CTX, apply)).rejects.toThrow(reason);
    expect(apply).not.toHaveBeenCalled();
    expect(f.state()).toBe(state);
    expect(f.state().nextMessageIndex).toBe(0);
    expect(f.state().skippedChainKeys.size).toBe(0);
    expect(await readFile(f.statePath, 'utf8')).toBe(before);
    await f.agent.receiveWorkspacePayloadWithSenderKey(valid, CG, CTX, apply);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(f.state().nextMessageIndex).toBe(index + 1);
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
    const applyKept = vi.fn(accepted), applyOld = vi.fn(accepted);
    const kept = f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(450), CG, CTX, applyKept);
    const old = f.agent.receiveWorkspacePayloadWithSenderKey(await f.message(10), CG, CTX, applyOld).catch(error => error);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(applyKept).not.toHaveBeenCalled();
      expect(f.state().nextMessageIndex).toBe(0);
    } finally { release.resolve(); await Promise.all([high, kept, old]); }
    expect(applyKept).toHaveBeenCalledTimes(1);
    expect((await old).message).toContain('replay rejected for index 10');
    expect(applyOld).not.toHaveBeenCalled();
    expect(f.state().nextMessageIndex).toBe(501);
    expect(f.state().skippedChainKeys.has(450)).toBe(false);
    expect(f.state().skippedChainKeys.size).toBe(63);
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
