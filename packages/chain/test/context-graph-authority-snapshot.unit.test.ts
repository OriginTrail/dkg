// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import type { ContextGraphAuthoritySnapshot } from '../src/chain-adapter.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { MockChainAdapter } from '../src/mock-adapter.js';
import {
  AUTHORITY,
  createAuthorityScenario,
  FINALIZED_HASH,
  GOVERNANCE,
  MEMBER,
  NAME_HASH,
  NEXT_POLICY_HASH,
  OWNER,
  POLICY_HASH,
  SECOND_AUTHORITY,
  SECOND_MEMBER,
} from './helpers/context-graph-authority-scenario.js';

interface AuthorityEvidence {
  readonly filters: Array<readonly [string, ...unknown[]]>;
  readonly ranges: Array<readonly [number, number]>;
  readonly staticCalls: Array<readonly [bigint, { blockTag: number }]>;
  readonly deploymentReads: Array<readonly [string, string, string]>;
  readonly readOptions: Array<Readonly<{ policy?: string; signal?: AbortSignal }>>;
  /** Every block tag the reader asked for, so `finalized` cannot creep back. */
  readonly blockReads: Array<string | number>;
  readonly headReads: number[];
}

interface EvmAuthorityHarness {
  readonly adapter: EVMChainAdapter;
  readonly evidence: AuthorityEvidence;
  readonly provider: Readonly<Record<string, unknown>>;
  advanceAuthorityHead(): void;
  replaceCachedAnchor(): void;
  replaceFinalizedHead(): void;
  holdCurrentStateRead(): Readonly<{ entered: Promise<void>; release(): void }>;
  holdBlockRead(tag: string | number): Readonly<{ entered: Promise<void>; release(): void }>;
  setPublishAuthorityAccountId(value: unknown): void;
  rotateContextGraphStorage(): void;
}

function makeEvmAuthorityAdapter(
  options: {
    reorg?: boolean;
    providerRangeLimit?: number;
    finalityConfirmations?: number;
    malformedCreationNameHash?: boolean;
  } = {},
): EvmAuthorityHarness {
  // The scenario needs the depth too: it derives the anchor height to tell an
  // anchor read apart from the stabilization fence at the same height, which is
  // what makes `reorg` injectable below depth 1.
  const scenario = createAuthorityScenario({
    reorg: options.reorg,
    ...(options.finalityConfirmations === undefined
      ? {}
      : { finalityConfirmations: options.finalityConfirmations }),
  });
  // The anchor the reader must pin: `chain.finalityConfirmations` applied to the
  // CURRENT chain head. Confirmation 1 is the head itself, and the head moves
  // (advanceAuthorityHead), so this is resolved per read, not captured once.
  const anchorNumber = () => (
    scenario.finalizedNumber - (options.finalityConfirmations ?? 1) + 1
  );
  const adapter: any = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:1',
    hubAddress: GOVERNANCE,
    privateKey: `0x${'11'.repeat(32)}`,
    allowNoAdminSigner: true,
    chainId: 'evm:31337',
    ...(options.finalityConfirmations === undefined
      ? {}
      : { finalityConfirmations: options.finalityConfirmations }),
  });
  adapter.initialized = true;
  adapter.init = async () => {};
  adapter.cgRegistryScanPageSize = 10;
  const evidence: AuthorityEvidence = {
    filters: [] as Array<readonly [string, ...unknown[]]>,
    ranges: [] as Array<readonly [number, number]>,
    staticCalls: [] as Array<readonly [bigint, { blockTag: number }]>,
    deploymentReads: [] as Array<readonly [string, string, string]>,
    readOptions: [],
    blockReads: [],
    headReads: [],
  };

  const contract = {
    interface: {
      getEvent: (name: string) => ({ topicHash: `topic:${name}` }),
      parseLog: (log: { parsed: unknown }) => log.parsed,
    },
    filters: Object.fromEntries([
      'ContextGraphCreated',
      'Transfer',
      'PublishPolicyUpdated',
      'PublishAuthorityUpdated',
      'AgentParticipantAdded',
      'AgentParticipantRemoved',
    ].map((name) => [
      name,
      (...args: readonly unknown[]) => {
        evidence.filters.push([name, ...args]);
        const expectedArgs = name === 'Transfer'
          ? [null, null, 9n]
          : [9n];
        expect(args).toEqual(expectedArgs);
        return { name, args };
      },
    ])),
    queryFilter: async (filter: { name: string }, fromBlock: number, toBlock: number) => {
      evidence.ranges.push([fromBlock, toBlock]);
      if (
        options.providerRangeLimit !== undefined
        && toBlock - fromBlock + 1 > options.providerRangeLimit
      ) {
        throw {
          cause: {
            info: {
              error: {
                message: `eth_getLogs is limited to ${options.providerRangeLimit} blocks`,
              },
            },
          },
        };
      }
      const events = scenario.renderQueryFilter(filter.name, fromBlock, toBlock);
      if (options.malformedCreationNameHash && filter.name === 'ContextGraphCreated') {
        for (const event of events) {
          event.args.nameHash = undefined;
          event.args[2] = undefined;
        }
      }
      return events;
    },
    getContextGraph: {
      staticCall: async (contextGraphId: bigint, readOptions: { blockTag: number }) => {
        evidence.staticCalls.push([contextGraphId, readOptions]);
        expect(contextGraphId).toBe(9n);
        expect(readOptions).toEqual({ blockTag: anchorNumber() });
        return scenario.readCurrentState();
      },
    },
    getAddress: async () => GOVERNANCE,
  };
  const provider = {
    getBlockNumber: async () => {
      const head = await scenario.getBlockNumber();
      evidence.headReads.push(head);
      return head;
    },
    getBlock: async (tag: string | number) => {
      const block = await scenario.getBlock(tag);
      // The head is read as `getBlock('latest')`, so record it as a HEAD read
      // rather than as a numbered anchor/fence read.
      if (tag === 'latest') evidence.headReads.push(block.number);
      else evidence.blockReads.push(tag);
      return block;
    },
    getNetwork: async () => ({ chainId: 31337n }),
  };
  adapter.contracts = {
    contextGraphStorage: { connect: () => contract },
  };
  adapter.readTipProvider = async (
    _label: string,
    read: (selectedProvider: typeof provider) => Promise<unknown>,
    readOptions: Readonly<{ policy?: string }>,
  ) => {
    evidence.readOptions.push(readOptions);
    return read(provider);
  };
  adapter.resolveContractDeployBlock = async (
    address: string,
    operation: string,
    label: string,
  ) => {
    evidence.deploymentReads.push([address, operation, label]);
    return { fromBlock: 7, head: 30, scanProviders: [] };
  };
  return {
    adapter: adapter as EVMChainAdapter,
    evidence,
    provider,
    advanceAuthorityHead: scenario.advanceAuthorityHead,
    replaceCachedAnchor: scenario.replaceCachedAnchor,
    replaceFinalizedHead: scenario.replaceFinalizedHead,
    holdCurrentStateRead: scenario.holdCurrentStateRead,
    holdBlockRead: scenario.holdBlockRead,
    setPublishAuthorityAccountId: scenario.setPublishAuthorityAccountId,
    rotateContextGraphStorage: () => adapter.applyHubRotationEventName('ContextGraphStorage'),
  };
}

describe('RFC-64 Context Graph authority snapshots', () => {
  it('reads one stable finalized EVM generation and derives monotonic epochs', async () => {
    const { adapter, evidence, advanceAuthorityHead } = makeEvmAuthorityAdapter();
    const snapshot = await adapter.getContextGraphAuthoritySnapshot(9n);

    expect(snapshot).toEqual({
      chainId: '31337',
      governanceContract: GOVERNANCE,
      contextGraphId: '9',
      owner: OWNER,
      active: true,
      accessPolicy: 1,
      publishPolicy: 0,
      publishAuthority: AUTHORITY,
      publishAuthorityAccountId: '7',
      participantAgents: [OWNER, MEMBER],
      nameHash: NAME_HASH,
      ownershipEra: '1',
      policyVersion: '3',
      rosterVersion: '3',
      sourceBlockNumber: '21',
      sourceBlockHash: POLICY_HASH,
    });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.participantAgents)).toBe(true);
    expect(evidence.staticCalls).toEqual([[9n, { blockTag: 30 }]]);
    expect(evidence.deploymentReads).toEqual([[
      GOVERNANCE,
      'getContextGraphAuthoritySnapshot',
      'ContextGraphStorage',
    ]]);
    expect(evidence.readOptions[0]).toMatchObject({ policy: 'wideLogScan' });
    expect(evidence.filters).toEqual([
      ['ContextGraphCreated', 9n],
      ['Transfer', null, null, 9n],
      ['PublishPolicyUpdated', 9n],
      ['PublishAuthorityUpdated', 9n],
      ['AgentParticipantAdded', 9n],
      ['AgentParticipantRemoved', 9n],
    ]);
    expect(evidence.ranges).toHaveLength(18);
    expect(evidence.ranges).toEqual(expect.arrayContaining([
      [7, 16],
      [17, 26],
      [27, 30],
    ]));

    const repeated = await adapter.getContextGraphAuthoritySnapshot(9n);
    expect(repeated).toEqual(snapshot);
    expect(evidence.deploymentReads).toHaveLength(1);
    expect(evidence.ranges).toHaveLength(18);
    expect(evidence.filters).toHaveLength(6);
    expect(evidence.staticCalls).toEqual([
      [9n, { blockTag: 30 }],
      [9n, { blockTag: 30 }],
    ]);

    advanceAuthorityHead();
    const advanced = await adapter.getContextGraphAuthoritySnapshot(9n);
    expect(advanced).toMatchObject({
      publishPolicy: 1,
      ownershipEra: '1',
      policyVersion: '4',
      rosterVersion: '3',
      sourceBlockNumber: '33',
      sourceBlockHash: NEXT_POLICY_HASH,
    });
    // Five event types are read once over only the unseen suffix. Creation is
    // immutable and is never scanned again.
    expect(evidence.ranges.slice(18)).toEqual(Array(5).fill([31, 35]));
    expect(evidence.deploymentReads).toHaveLength(1);
  });

  it('splits provider-capped ranges through the real adapter queryFilter boundary', async () => {
    const { adapter, evidence } = makeEvmAuthorityAdapter({ providerRangeLimit: 10 });
    (adapter as any).cgRegistryScanPageSize = 30;

    const snapshot = await adapter.getContextGraphAuthoritySnapshot(9n);

    expect(snapshot).toMatchObject({
      contextGraphId: '9',
      owner: OWNER,
      publishPolicy: 0,
      ownershipEra: '1',
      policyVersion: '3',
      rosterVersion: '3',
    });
    // The provider states its cap, so the refused page is re-read in cap-sized
    // requests rather than halves...
    expect(evidence.ranges).toEqual(expect.arrayContaining([
      [7, 30],
      [7, 16],
      [17, 26],
      [27, 30],
    ]));
    // ...and the cap is learned for the provider once: every later event
    // stream starts at it instead of being refused first.
    expect(evidence.ranges.filter(([from, to]) => from === 7 && to === 30)).toHaveLength(1);
    expect(evidence.ranges.every(([from, to]) => (from === 7 && to === 30) || to - from + 1 <= 10))
      .toBe(true);
  });

  it('anchors the legacy authority read at chain.finalityConfirmations', async () => {
    // The `finalized` RPC tag is the ENDPOINT's consensus marker — ~600 blocks
    // (~20 minutes) behind head on Base Sepolia and not operator-configurable.
    // A freshly registered Context Graph stayed absent from the authority view
    // for that whole window, so both peers fenced each other's catalog traffic.
    // The anchor is now head - confirmations + 1, and the tag is never asked for.
    const { adapter, evidence } = makeEvmAuthorityAdapter({ finalityConfirmations: 4 });

    await expect(adapter.getContextGraphAuthoritySnapshot(9n))
      .resolves.toMatchObject({ contextGraphId: '9', owner: OWNER.toLowerCase() });

    expect(evidence.headReads).toEqual([30]);
    // head 30 at depth 4 pins 30 - 4 + 1 = 27, and that is the FIRST block read.
    expect(evidence.blockReads[0]).toBe(27);
    expect(evidence.blockReads).not.toContain('finalized');
    // The current-state read is pinned to the same anchor, not to the head.
    expect(evidence.staticCalls.map(([, at]) => at)).toEqual([{ blockTag: 27 }]);
    // Nothing above the anchor is ever scanned.
    expect(evidence.ranges.every(([, toBlock]) => toBlock <= 27)).toBe(true);
  });

  it('rejects a finalized anchor that changes while the generation is read', async () => {
    await expect(makeEvmAuthorityAdapter({ reorg: true }).adapter
      .getContextGraphAuthoritySnapshot(9n))
      .rejects.toThrow('anchor changed');
  });

  it('rejects an anchor that changes at a CONFIGURED depth, not just at the head', async () => {
    // The anchor-moved fence has to hold at every depth this PR made
    // configurable, not only where the anchor happens to be the head. The
    // scenario keys its anchor-vs-fence discriminator on the DERIVED anchor
    // height for exactly this reason: keyed on the head it never disarms below
    // depth 1, so `{ reorg: true, finalityConfirmations: 4 }` silently injected
    // no reorg at all and this case asserted nothing.
    const { adapter, evidence } = makeEvmAuthorityAdapter({
      reorg: true,
      finalityConfirmations: 4,
    });

    await expect(adapter.getContextGraphAuthoritySnapshot(9n))
      .rejects.toThrow('anchor changed');
    // Head 30 at depth 4 pins 27, and the fence re-read that height — not 30.
    expect(evidence.headReads).toEqual([30]);
    expect(evidence.blockReads).toContain(27);
    expect(evidence.blockReads).not.toContain(30);
  });

  it('rejects a malformed creation-event name hash at the adapter boundary', async () => {
    await expect(makeEvmAuthorityAdapter({ malformedCreationNameHash: true }).adapter
      .getContextGraphAuthoritySnapshot(9n))
      .rejects.toThrow('invalid ContextGraphCreated name hash');
  });

  it('rechecks the anchor after a delayed concurrent current-state read', async () => {
    const harness = makeEvmAuthorityAdapter();
    const gate = harness.holdCurrentStateRead();
    const pending = harness.adapter.getContextGraphAuthoritySnapshot(9n);
    await gate.entered;
    // History can finish while the static call is held. Replacing the anchor
    // here must still invalidate the combined snapshot and its watermark.
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.replaceFinalizedHead();
    gate.release();
    await expect(pending).rejects.toThrow('anchor changed');
  });

  it('lets adapter failover leave a stalled same-head history reader behind', async () => {
    const { adapter: typedAdapter } = makeEvmAuthorityAdapter();
    const adapter = typedAdapter as any;
    const baseContract = adapter.contracts.contextGraphStorage.connect();
    const historyEntered = Promise.withResolvers<void>();
    const stalledHistory = new Promise<never>(() => {});
    const makeProvider = () => ({
      getBlockNumber: async () => 30,
      getBlock: async (tag: string | number) => ({
        number: typeof tag === 'string' ? 30 : Number(tag),
        hash: FINALIZED_HASH,
      }),
      getNetwork: async () => ({ chainId: 31337n }),
    });
    const stalledProvider = makeProvider();
    const healthyProvider = makeProvider();
    const stalledContract = {
      ...baseContract,
      queryFilter: async () => {
        historyEntered.resolve();
        return stalledHistory;
      },
    };
    const connectedProviders: object[] = [];
    adapter.contracts.contextGraphStorage = {
      connect: (provider: object) => {
        connectedProviders.push(provider);
        return provider === stalledProvider ? stalledContract : baseContract;
      },
    };
    adapter.readTipProvider = async (
      _label: string,
      read: (provider: object) => Promise<unknown>,
    ) => {
      const stalledAttempt = read(stalledProvider);
      void stalledAttempt.catch(() => {});
      await historyEntered.promise;
      return read(healthyProvider);
    };

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        typedAdapter.getContextGraphAuthoritySnapshot(9n),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error('healthy authority provider remained captured by stalled reader')),
            1_000,
          );
        }),
      ]);
      expect(result).toMatchObject({
        contextGraphId: '9',
        nameHash: NAME_HASH,
        sourceBlockNumber: '21',
      });
      expect(connectedProviders).toEqual([stalledProvider, healthyProvider]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  });

  it('discards the incremental watermark when its finalized anchor was replaced', async () => {
    const { adapter, evidence, advanceAuthorityHead, replaceCachedAnchor } =
      makeEvmAuthorityAdapter();
    await adapter.getContextGraphAuthoritySnapshot(9n);
    advanceAuthorityHead();
    replaceCachedAnchor();

    await expect(adapter.getContextGraphAuthoritySnapshot(9n)).resolves.toMatchObject({
      publishPolicy: 1,
      policyVersion: '4',
    });
    expect(evidence.deploymentReads).toHaveLength(2);
    expect(evidence.ranges.slice(18)).toEqual(
      Array.from({ length: 6 }, () => [[7, 16], [17, 26], [27, 35]]).flat(),
    );
  });

  it('a repeated cold load reuses the immutable deploy block without another head probe', async () => {
    // The legacy (index-less) cold path keeps only `fromBlock`. With the REAL resolver wired,
    // the second cold load — forced by a replaced anchor — must not re-probe `eth_blockNumber`.
    const { adapter, evidence, provider, advanceAuthorityHead, replaceCachedAnchor } =
      makeEvmAuthorityAdapter();
    const raw = adapter as any;
    delete raw.resolveContractDeployBlock;
    let headProbes = 0;
    raw.providers = [{
      ...provider,
      send: async (method: string) => {
        if (method === 'eth_chainId') return '0x7a69';
        throw new Error(`Unexpected RPC method: ${method}`);
      },
      getBlockNumber: async () => { headProbes += 1; return 30; },
      getCode: async (_address: string, block?: number) => (
        block === undefined || block >= 7 ? '0x6000' : '0x'
      ),
    }];

    await adapter.getContextGraphAuthoritySnapshot(9n);
    expect(headProbes).toBe(1);
    expect(evidence.ranges).toEqual(expect.arrayContaining([[7, 16]]));

    advanceAuthorityHead();
    replaceCachedAnchor();
    await adapter.getContextGraphAuthoritySnapshot(9n);
    // A second full cold scan from the deploy block ran...
    expect(evidence.ranges.slice(18)).toEqual(
      Array.from({ length: 6 }, () => [[7, 16], [17, 26], [27, 35]]).flat(),
    );
    // ...anchored by the cached deploy block: no second probe.
    expect(headProbes).toBe(1);
  });

  it('clears cached generations when ContextGraphStorage rotates', async () => {
    const { adapter, evidence, rotateContextGraphStorage } = makeEvmAuthorityAdapter();
    await adapter.getContextGraphAuthoritySnapshot(9n);
    rotateContextGraphStorage();
    await adapter.getContextGraphAuthoritySnapshot(9n);
    expect(evidence.deploymentReads).toHaveLength(2);
    expect(evidence.ranges).toHaveLength(36);
  });

  it('does not advance the history watermark when a late snapshot field fails to decode', async () => {
    const harness = makeEvmAuthorityAdapter();
    await harness.adapter.getContextGraphAuthoritySnapshot(9n);
    harness.advanceAuthorityHead();
    harness.setPublishAuthorityAccountId('not-a-uint256');
    await expect(harness.adapter.getContextGraphAuthoritySnapshot(9n)).rejects.toThrow();
    harness.setPublishAuthorityAccountId(0n);

    await expect(harness.adapter.getContextGraphAuthoritySnapshot(9n)).resolves.toMatchObject({
      publishAuthorityAccountId: '0',
      policyVersion: '4',
    });
    expect(harness.evidence.ranges.slice(18)).toEqual(Array(10).fill([31, 35]));
  });

  it('provides the same authority surface in offline mock-chain mode', async () => {
    const mock = new MockChainAdapter('mock:31337', OWNER);
    const created = await mock.createOnChainContextGraph({
      accessPolicy: 1,
      publishPolicy: 0,
      publishAuthority: AUTHORITY,
      publishAuthorityAccountId: 0n,
      participantAgents: [MEMBER],
      nameHash: NAME_HASH,
    });

    await expect(mock.getContextGraphAuthoritySnapshot(created.contextGraphId))
      .resolves.toMatchObject({
        chainId: '31337',
        contextGraphId: created.contextGraphId.toString(10),
        owner: OWNER,
        accessPolicy: 1,
        publishPolicy: 0,
        publishAuthority: AUTHORITY,
        participantAgents: [MEMBER],
        nameHash: NAME_HASH,
        ownershipEra: '0',
        policyVersion: '0',
        rosterVersion: '0',
      });
  });

  it('advances mock authority high-waters and source evidence across every mutation class', async () => {
    const mock = new MockChainAdapter('mock:31337', OWNER);
    const created = await mock.createOnChainContextGraph({
      accessPolicy: 1,
      publishPolicy: 0,
      publishAuthority: AUTHORITY,
      publishAuthorityAccountId: 0n,
      participantAgents: [MEMBER],
      nameHash: NAME_HASH,
    });
    let accepted: ContextGraphAuthoritySnapshot | undefined;
    const accept = (snapshot: ContextGraphAuthoritySnapshot) => {
      if (accepted !== undefined) {
        const policyChanged = snapshot.owner !== accepted.owner
          || snapshot.publishPolicy !== accepted.publishPolicy
          || snapshot.publishAuthority !== accepted.publishAuthority
          || snapshot.publishAuthorityAccountId !== accepted.publishAuthorityAccountId;
        const rosterChanged = snapshot.participantAgents.join(',')
          !== accepted.participantAgents.join(',');
        if (policyChanged) {
          expect(BigInt(snapshot.sourceBlockNumber))
            .toBeGreaterThan(BigInt(accepted.sourceBlockNumber));
          expect(snapshot.sourceBlockHash).not.toBe(accepted.sourceBlockHash);
          expect(BigInt(snapshot.policyVersion))
            .toBeGreaterThan(BigInt(accepted.policyVersion));
        } else {
          expect(snapshot.sourceBlockNumber).toBe(accepted.sourceBlockNumber);
          expect(snapshot.sourceBlockHash).toBe(accepted.sourceBlockHash);
          expect(snapshot.policyVersion).toBe(accepted.policyVersion);
        }
        if (snapshot.owner !== accepted.owner) {
          expect(BigInt(snapshot.ownershipEra))
            .toBeGreaterThan(BigInt(accepted.ownershipEra));
        }
        if (rosterChanged) {
          expect(BigInt(snapshot.rosterVersion))
            .toBeGreaterThan(BigInt(accepted.rosterVersion));
        }
      }
      accepted = snapshot;
    };
    const readAndAccept = async () => {
      const snapshot = await mock.getContextGraphAuthoritySnapshot(created.contextGraphId);
      accept(snapshot);
      return snapshot;
    };
    const expectSource = (
      snapshot: ContextGraphAuthoritySnapshot,
      tx: { blockNumber: number },
    ) => {
      expect(snapshot.sourceBlockNumber).toBe(tx.blockNumber.toString(10));
      expect(snapshot.sourceBlockHash)
        .toBe(`0x${tx.blockNumber.toString(16).padStart(64, '0')}`);
    };

    const initial = await readAndAccept();
    expect(initial).toMatchObject({
      ownershipEra: '0',
      policyVersion: '0',
      rosterVersion: '0',
    });
    expectSource(initial, created);

    await mock.addContextGraphParticipantAgent(
      created.contextGraphId,
      SECOND_MEMBER,
    );
    const afterAdd = await readAndAccept();
    expect(afterAdd).toMatchObject({
      participantAgents: [MEMBER, SECOND_MEMBER],
      ownershipEra: '0',
      policyVersion: '0',
      rosterVersion: '1',
    });
    expect(afterAdd.sourceBlockNumber).toBe(initial.sourceBlockNumber);
    expect(afterAdd.sourceBlockHash).toBe(initial.sourceBlockHash);

    await mock.removeContextGraphParticipantAgent(
      created.contextGraphId,
      SECOND_MEMBER,
    );
    const afterRemove = await readAndAccept();
    expect(afterRemove).toMatchObject({
      participantAgents: [MEMBER],
      ownershipEra: '0',
      policyVersion: '0',
      rosterVersion: '2',
    });
    expect(afterRemove.sourceBlockNumber).toBe(initial.sourceBlockNumber);
    expect(afterRemove.sourceBlockHash).toBe(initial.sourceBlockHash);

    const authorityUpdated = await mock.__updateContextGraphPublishAuthority(
      created.contextGraphId,
      SECOND_AUTHORITY,
    );
    const afterAuthority = await readAndAccept();
    expect(afterAuthority).toMatchObject({
      publishAuthority: SECOND_AUTHORITY,
      ownershipEra: '0',
      policyVersion: '1',
      rosterVersion: '2',
    });
    expectSource(afterAuthority, authorityUpdated);

    const policyUpdated = await mock.__updateContextGraphPublishPolicy(
      created.contextGraphId,
      1,
    );
    const afterPolicy = await readAndAccept();
    expect(afterPolicy).toMatchObject({
      publishPolicy: 1,
      publishAuthority: null,
      publishAuthorityAccountId: '0',
      ownershipEra: '0',
      policyVersion: '2',
      rosterVersion: '2',
    });
    expectSource(afterPolicy, policyUpdated);

    const transferred = await mock.__transferContextGraphOwnership(
      created.contextGraphId,
      SECOND_MEMBER,
    );
    const afterTransfer = await readAndAccept();
    expect(afterTransfer).toMatchObject({
      owner: SECOND_MEMBER,
      ownershipEra: '1',
      policyVersion: '3',
      rosterVersion: '3',
    });
    expectSource(afterTransfer, transferred);

    const ownerCuratedMock = new MockChainAdapter('mock:31338', OWNER);
    const ownerCurated = await ownerCuratedMock.createOnChainContextGraph({
      accessPolicy: 1,
      publishPolicy: 0,
      publishAuthority: OWNER,
      publishAuthorityAccountId: 0n,
      participantAgents: [MEMBER],
      nameHash: NAME_HASH,
    });
    const ownerCuratedInitial = await ownerCuratedMock.getContextGraphAuthoritySnapshot(
      ownerCurated.contextGraphId,
    );
    expect(ownerCuratedInitial).toMatchObject({
      owner: OWNER,
      publishAuthority: OWNER,
      ownershipEra: '0',
      policyVersion: '0',
      rosterVersion: '0',
    });

    const ownerCuratedTransfer = await ownerCuratedMock.__transferContextGraphOwnership(
      ownerCurated.contextGraphId,
      SECOND_MEMBER,
    );
    const ownerCuratedAfterTransfer = await ownerCuratedMock.getContextGraphAuthoritySnapshot(
      ownerCurated.contextGraphId,
    );
    expect(ownerCuratedAfterTransfer).toMatchObject({
      owner: SECOND_MEMBER,
      publishAuthority: SECOND_MEMBER,
      publishAuthorityAccountId: '0',
      ownershipEra: '1',
      policyVersion: '2',
      rosterVersion: '1',
    });
    expectSource(ownerCuratedAfterTransfer, ownerCuratedTransfer);
  });
});
