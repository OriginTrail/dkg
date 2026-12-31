import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  StorageACKRegistrationRuntime,
  shouldRepairACKWallets,
  type StorageACKRegistrationAttempt,
} from '../src/p2p/storage-ack-registration-runtime.js';
import type { StorageACKEndpoint } from '../src/p2p/storage-ack-endpoint.js';
import { createStorageACKRegistrationPlan, type StorageACKRegistrarPorts } from '../src/p2p/storage-ack-registrar.js';
import {
  PROTOCOL_STORAGE_ACK,
  PROTOCOL_STORAGE_UPDATE_ACK,
  STORAGE_ACK_DECLINE_CODES,
  TypedEventBus,
  computeUpdateACKDigest,
  createOperationContext,
  decodeStorageACK,
  encodeUpdateIntent,
  isStorageACKDecline,
} from '@origintrail-official/dkg-core';
import { EVMChainAdapter } from '@origintrail-official/dkg-chain';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';

function endpoint(): StorageACKEndpoint & { dispose: ReturnType<typeof vi.fn> } {
  return { dispatch: vi.fn(() => {
    const response = Promise.resolve(new Uint8Array([1]));
    return { response, completion: response };
  }), dispose: vi.fn() };
}

afterEach(() => vi.useRealTimers());

describe('StorageACK registration session', () => {
  it('blocks teardown after a non-cooperative registration exceeds the drain deadline', async () => {
    vi.useFakeTimers();
    const runtime = new StorageACKRegistrationRuntime();
    const staleEndpoint = endpoint();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const starting = runtime.startGeneration({
      attempt: async () => {
        entered();
        await gate;
        return { kind: 'registered', endpoint: staleEndpoint } as const;
      },
      retryDelayMs: 1_000,
      isStarted: () => true,
      onError: vi.fn(),
      onRetryScheduled: vi.fn(),
    });
    await inside;
    let finished = false;
    const drained = runtime.closeAndDrain().then(
      () => { finished = true; return undefined; },
      (error: unknown) => { finished = true; return error; },
    );
    await vi.advanceTimersByTimeAsync(4_999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const drainError = await drained;
    expect(drainError).toBeInstanceOf(Error);
    expect((drainError as Error).message).toMatch(/teardown blocked/);
    expect(runtime.endpoint).toBeNull();
    release();
    await starting;
    expect(staleEndpoint.dispose).toHaveBeenCalledOnce();
    expect(runtime.endpoint).toBeNull();
  });

  it('fences an old sender and drains its non-cooperative work after a new session begins', async () => {
    const runtime = new StorageACKRegistrationRuntime();
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const work = new Promise<Uint8Array>((resolve) => { release = () => resolve(new Uint8Array([1])); });
    await runtime.startGeneration({
      attempt: async () => ({
        kind: 'registered',
        endpoint: { dispatch: () => { entered(); return { response: work, completion: work }; }, dispose: vi.fn() },
      }),
      retryDelayMs: 1_000,
      isStarted: () => true,
      onError: vi.fn(),
      onRetryScheduled: vi.fn(),
    });
    const oldSend = runtime.createLocalSender();
    const localWork = (endpoint: StorageACKEndpoint, signal: AbortSignal) => endpoint.dispatch({
        protocol: PROTOCOL_STORAGE_ACK, data: new Uint8Array([1]), peerId: 'self', signal,
      });
    const first = oldSend(1_000, localWork)
      .catch((error: unknown) => error);
    await inside;
    runtime.retireCurrentGeneration();
    expect(() => oldSend(1_000, localWork))
      .toThrow(/transport is closed/);
    let drained = false;
    const stopping = runtime.closeAndDrain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(await first).toBeInstanceOf(Error);
    release();
    await stopping;
    expect(drained).toBe(true);
  });

  it('retries transient signer failover until one replacement owns the endpoint', async () => {
    vi.useFakeTimers();
    const runtime = new StorageACKRegistrationRuntime();
    const first = endpoint();
    const replacement = endpoint();
    let firstSignerLost!: () => boolean;
    const attempt = vi.fn(async (command: StorageACKRegistrationAttempt,
      context: { signerLost(): boolean }) => {
      const phase = command.kind;
      if (phase === 'initial') {
        firstSignerLost = context.signerLost;
        return { kind: 'registered', endpoint: first } as const;
      }
      expect(shouldRepairACKWallets(command)).toBe(false);
      if (phase === 'failover') throw new Error('chain temporarily unavailable');
      if (attempt.mock.calls.filter(([call]) => call.kind === 'retry-failover').length === 1) {
        return { kind: 'retryable' } as const;
      }
      return { kind: 'registered', endpoint: replacement } as const;
    });
    const onError = vi.fn();
    const onRetryScheduled = vi.fn();
    await runtime.startGeneration({
      attempt,
      retryDelayMs: 1_000,
      isStarted: () => true,
      onError,
      onRetryScheduled,
    });
    expect(runtime.endpoint).toBe(first);
    expect(firstSignerLost()).toBe(true);
    expect(firstSignerLost()).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(runtime.endpoint).toBeNull();
    expect(onError).toHaveBeenCalledWith('failover', expect.any(Error));
    expect(onRetryScheduled).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(runtime.endpoint).toBeNull();
    expect(onRetryScheduled).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runtime.endpoint).toBe(replacement);
    expect(attempt.mock.calls.map(([call]) => call.kind))
      .toEqual(['initial', 'failover', 'retry-failover', 'retry-failover']);
    expect(replacement.dispose).not.toHaveBeenCalled();
    await runtime.closeAndDrain();
    expect(replacement.dispose).toHaveBeenCalledOnce();
  });
});

describe('StorageACK registration against a Hub that replaces the lifecycle contract', () => {
  const HUB = '0x0000000000000000000000000000000000000001';
  const FIRST = '0x0000000000000000000000000000000000000002';
  const REPLACEMENT = '0x0000000000000000000000000000000000000003';
  const LIFECYCLE = 'KnowledgeAssetsLifecycle';
  const root = new Uint8Array(32).fill(7);
  let chain: any;
  afterEach(() => { chain?.destroy(); vi.restoreAllMocks(); });

  /** The registered update route of a Core whose chain adapter is real above its Hub reads. */
  async function core() {
    const wallet = new ethers.Wallet(ethers.Wallet.createRandom().privateKey);
    chain = new EVMChainAdapter({
      rpcUrl: 'http://127.0.0.1:1', privateKey: wallet.privateKey,
      hubAddress: HUB, tokenAddress: HUB, chainId: 'evm:31337', allowNoAdminSigner: true,
    });
    const hub = { lifecycle: FIRST, reachable: true, lifecycleReads: 0 };
    vi.spyOn(chain, 'readContract').mockImplementation(async (...args: unknown[]) => {
      if (!hub.reachable) throw new Error('endpoint is down');
      if (args[3] !== LIFECYCLE) return HUB;
      hub.lifecycleReads += 1;
      return hub.lifecycle;
    });
    vi.spyOn(chain, 'startChainIndexRuntime').mockImplementation(() => {});
    vi.spyOn(chain, 'startHubRotationListener').mockResolvedValue(undefined);
    vi.spyOn(chain, 'getEvmChainId').mockResolvedValue(31337n);
    vi.spyOn(chain, 'isOperationalWalletRegistered').mockResolvedValue(true);

    const routes = new Map<string, (data: Uint8Array, peerId: string) => Promise<Uint8Array>>();
    const plan = createStorageACKRegistrationPlan({
      store: new OxigraphStore(),
      eventBus: new TypedEventBus(),
      messenger: {
        registerGroup: (entries: ReadonlyArray<{ protocolId: string; handler: never }>) => {
          for (const entry of entries) routes.set(entry.protocolId, entry.handler);
          return () => routes.clear();
        },
      },
      localPeerId: () => 'core-peer',
      resolveConfirmedACKSigner: async () => ({ wallet, retryable: false }),
      ensureWalletsRegistered: async () => true,
      resolveCgCurationForAck: async () => true,
      recordStorageAckDecline: vi.fn(),
      gossipWireIdFor: (id: string) => id,
      getSwmSubscriptionSource: () => undefined,
      syncPressureSnapshot: () => ({ queuedByPriorityClass: {} }),
      chain,
      config: { storageAckTiming: { handlerDeadlineMs: 5_000 } },
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
      writeLocks: new Map(),
      bootCtx: createOperationContext('connect'),
      signerCandidates: [wallet],
      initialIdentityId: 17n,
      isRegistered: () => false,
      isStarted: () => true,
    } as unknown as StorageACKRegistrarPorts);
    const outcome = await plan.attempt({ kind: 'initial' }, {
      isActive: () => true,
      guard: (work) => work(),
      signerLost: () => false,
      trackRemoteCompletion: () => {},
    });
    expect(outcome.kind).toBe('registered');

    /** What a publisher gets back for a curated update that commits no catalog. */
    const ask = async () => decodeStorageACK(await routes.get(PROTOCOL_STORAGE_UPDATE_ACK)!(encodeUpdateIntent({
      kaId: '7', contextGraphId: '42', preUpdateMerkleRootCount: 1, newMerkleRoot: root, newByteSize: 100,
      newTokenAmount: '1000', mintAmount: 0, burnTokenIds: [], newMerkleLeafCount: 1,
      publisherPeerId: 'publisher-peer', isEncryptedPayload: true,
    }), 'publisher-peer'));
    const expectSignedFor = async (address: string) => {
      const ack = await ask();
      expect(isStorageACKDecline(ack), ack.declineMessage).toBe(false);
      const digest = computeUpdateACKDigest(31337n, address, 42n, 7n, 1n, root, 100n, 1000n, 0n, [], 1n);
      expect(ethers.recoverAddress(ethers.hashMessage(digest), {
        r: ethers.hexlify(new Uint8Array(ack.coreNodeSignatureR)),
        yParityAndS: ethers.hexlify(new Uint8Array(ack.coreNodeSignatureVS)),
      })).toBe(wallet.address);
    };
    return { hub, ask, expectSignedFor };
  }

  it('signs for the replacement without a new registration', async () => {
    const { hub, expectSignedFor } = await core();
    await expectSignedFor(FIRST);
    await expectSignedFor(FIRST);
    // Registration read it; no request did.
    expect(hub.lifecycleReads).toBe(1);

    hub.lifecycle = REPLACEMENT;
    chain.applyHubRotationEventName(LIFECYCLE);
    await expectSignedFor(REPLACEMENT);
    await expectSignedFor(REPLACEMENT);
    expect(hub.lifecycleReads).toBe(2);
  });

  it('keeps signing through an endpoint failure unless the Hub replaced the contract', async () => {
    const { hub, ask, expectSignedFor } = await core();
    hub.reachable = false;
    await expectSignedFor(FIRST);
    // Another contract's rotation leaves this address in force.
    chain.applyHubRotationEventName('ParametersStorage');
    await expectSignedFor(FIRST);

    hub.lifecycle = REPLACEMENT;
    chain.applyHubRotationEventName(LIFECYCLE);
    const declined = await ask();
    expect(declined.declineCode).toBe(STORAGE_ACK_DECLINE_CODES.CORE_TEMPORARILY_UNAVAILABLE);
    expect(declined.declineMessage).toBe('lifecycle contract address unavailable');

    hub.reachable = true;
    await expectSignedFor(REPLACEMENT);
  });

  it.each([
    ['removed and set again', () => chain.applyHubRotationEventName(LIFECYCLE)],
    ['dropped with all other bindings', () => chain.invalidateAllBoundContracts()],
  ])('signs again after the contract was %s and one endpoint did not know it', async (_label, reset) => {
    const { hub, ask, expectSignedFor } = await core();
    hub.lifecycle = ethers.ZeroAddress;
    reset();
    expect((await ask()).declineCode).toBe(STORAGE_ACK_DECLINE_CODES.CORE_TEMPORARILY_UNAVAILABLE);

    hub.lifecycle = FIRST;
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 5_000);
    await expectSignedFor(FIRST);
  });
});
