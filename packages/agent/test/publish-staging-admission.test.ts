// SPDX-License-Identifier: Apache-2.0

/**
 * A publish of a new version stages it in Shared Working Memory first. A
 * receiver lease or a retirement that fences the graph at that moment is
 * normally gone within milliseconds to seconds, so the staging waits for it
 * instead of failing the publish, for 30 seconds at most.
 *
 * Everything here is the agent's own wiring: a real agent with its real
 * publisher and store, and the real fence of its boundary state, raised by a
 * real receiver lease. Only the clock is faked where a bound is measured. The
 * chain half of a publish, which comes after the staging, is not run.
 */
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { type AuthorCatalogScopeV1 } from '@origintrail-official/dkg-core';
import {
  resolveKnowledgeAssetWorkspaceHead,
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
  swmKaWriteLockKey,
  withKeyedLocks,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DKGAgent } from '../src/index.js';
import { type Rfc64LegacySwmFenceEventV1 } from '../src/rfc64/legacy-swm-boundary-fence-v1.js';
import {
  acquireRfc64LegacySwmBoundaryReceiverLeaseV1,
  awaitRfc64LegacySwmPromoteAdmissionV1,
  describeRfc64LegacySwmFenceEventV1,
  initializeRfc64LegacySwmBoundaryV1,
  readRfc64LegacySwmBoundaryCountV1,
} from '../src/rfc64/legacy-swm-boundary-v1.js';

const AUTHOR = '0x1111111111111111111111111111111111111111';
const CG = `${AUTHOR}/publish-staging`;
const UAL = `did:dkg:otp:20430/${AUTHOR}/1`;
const FENCE_CODE = 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS';
const SCOPE = Object.freeze({
  networkId: 'otp:20430',
  contextGraphId: CG,
  governanceChainId: null,
  governanceContractAddress: null,
  ownershipTransitionDigest: null,
  subGraphName: null,
  authorAddress: AUTHOR,
  era: '0',
  bucketCount: '1',
}) as AuthorCatalogScopeV1;
const quads = (value: string): Quad[] => [
  { subject: 'urn:asset', predicate: 'urn:value', object: `"${value}"`, graph: '' },
];

const roots: string[] = [];
const agents: DKGAgent[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => {})));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function secureDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dkg-publish-staging-'));
  await chmod(dir, 0o700);
  roots.push(dir);
  return dir;
}

async function node() {
  const store = new OxigraphStore();
  const agent = await DKGAgent.create({
    name: 'PublishStagingNode',
    dataDir: await secureDir(),
    listenPort: 0,
    listenHost: '127.0.0.1',
    store,
    chainAdapter: new NoChainAdapter(),
    nodeRole: 'edge',
    skills: [],
  });
  agents.push(agent);
  const events: Rfc64LegacySwmFenceEventV1[] = [];
  await initializeRfc64LegacySwmBoundaryV1(agent, await secureDir(), store, {
    onFenceEvent: (event) => events.push(event),
  });
  const internals = agent as unknown as {
    publisher: {
      stageKnowledgeAssetSharedWorkingMemoryV1(input: object): Promise<{ shareOperationId: string }>;
      resolveDurableRootMaterializationAtomicCompanion: { awaitAdmission?: (input: object) => Promise<void> };
    };
    writeLocks: Map<string, Promise<void>>;
  };
  // Counts the staging's waits; each one goes on to the agent's own.
  let waits = 0;
  const resolver = internals.publisher.resolveDurableRootMaterializationAtomicCompanion;
  const { awaitAdmission } = resolver;
  if (awaitAdmission !== undefined) {
    resolver.awaitAdmission = (identity) => { waits += 1; return awaitAdmission(identity); };
  }
  const input = {
    contextGraphId: CG,
    kaUal: UAL,
    assertionVersion: '2',
    shareOperationId: 'publish-operation',
    quads: quads('second version'),
    privateTripleCount: 0,
    publisherPeerId: 'publisher-peer',
    accessPolicy: 'public' as const,
  };
  const stage = (extra: object = {}) => {
    const outcome: { state: 'waiting' | 'staged' | 'refused'; error?: any } = { state: 'waiting' };
    const done = internals.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({ ...input, ...extra })
      .then(() => { outcome.state = 'staged'; }, (error) => { outcome.state = 'refused'; outcome.error = error; });
    /** Until the staging sleeps in its wait number `count`, or is over. Moves no faked clock. */
    const waiting = async (count = 1): Promise<void> => {
      while (waits < count && outcome.state === 'waiting') await new Promise<void>((resolve) => setImmediate(resolve));
    };
    return { outcome, done, waiting };
  };
  const graphManager = new GraphManager(store);
  const head = () => resolveKnowledgeAssetWorkspaceHead({ store, graphManager, contextGraphId: CG, kaUal: UAL });
  return { agent, store, graphManager, events, stage, input, head, writeLocks: internals.writeLocks };
}

function fakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
}

describe('the staging of a publish behind a receiver lease', () => {
  it('goes through once the lease is released', async () => {
    const { agent, stage, head } = await node();
    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(agent, SCOPE);
    const publish = stage();
    await publish.waiting();
    expect(publish.outcome.state).toBe('waiting');
    expect(await head()).toBeUndefined();

    lease.release();
    await publish.done;
    expect(publish.outcome).toEqual({ state: 'staged' });
    expect(await head()).toMatchObject({ assertionVersion: '2', shareOperationId: 'publish-operation' });
    expect(readRfc64LegacySwmBoundaryCountV1(agent, CG)).toBe(1);
  });

  it('leaves the write lock of the asset to the lease while it waits', async () => {
    const { agent, stage, writeLocks } = await node();
    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(agent, SCOPE);
    const publish = stage();
    await publish.waiting();
    // What a lease does with a finalized copy before it lets go of its fence.
    await withKeyedLocks(writeLocks, [swmKaWriteLockKey(CG, undefined, UAL)], async () => {
      expect(publish.outcome.state).toBe('waiting');
    });
    lease.release();
    await publish.done;
    expect(publish.outcome.state).toBe('staged');
  });

  it('holds a queued publish the same way and then records its marker', async () => {
    const { agent, stage } = await node();
    const first = stage();
    await first.done;
    expect(first.outcome).toEqual({ state: 'staged' });
    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(agent, SCOPE);
    const queued = stage({ reuseExistingOperation: true });
    await queued.waiting();
    expect(queued.outcome.state).toBe('waiting');
    lease.release();
    await queued.done;
    expect(queued.outcome).toEqual({ state: 'staged' });
  });

  it('is refused after 30 seconds under a lease that stays, with nothing written', async () => {
    const { agent, stage, head, events } = await node();
    fakeClock();
    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(agent, SCOPE);
    const publish = stage();
    await publish.waiting();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(publish.outcome.state).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1_000);
    await publish.done;
    expect(publish.outcome.state).toBe('refused');
    expect(publish.outcome.error).toMatchObject({ code: FENCE_CODE, fenceSource: 'receiver-lease' });
    expect(await head()).toBeUndefined();
    expect(events.filter((event) => event.kind === 'admission-wait').map(describeRfc64LegacySwmFenceEventV1)).toEqual([
      `A publish of ${UAL} stopped waiting after 30000 ms for the RFC-64 legacy SWM fence raised by receiver-lease `
        + `on the graph of ${CG} (wait-limit); the publish is refused, and a queued publish is retried later`,
    ]);
    lease.release();
  });

  it('is refused at once when the node begins to stop', async () => {
    const { agent, stage, head } = await node();
    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(agent, SCOPE);
    const publish = stage();
    await publish.waiting();
    expect(publish.outcome.state).toBe('waiting');
    agent.beginShutdown();
    await publish.done;
    expect(publish.outcome.error).toMatchObject({ code: FENCE_CODE });
    expect(await head()).toBeUndefined();
    lease.release();
  });

  it('is held for six seconds only while as many shares as the node holds are waiting already', async () => {
    const { agent, stage } = await node();
    fakeClock();
    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(agent, SCOPE);
    const shares = Array.from({ length: 16 }, () => awaitRfc64LegacySwmPromoteAdmissionV1(agent, CG, UAL));
    const publish = stage();
    // The staging looks again after each of its short waits, three times in all.
    for (let wait = 1; wait <= 3; wait += 1) {
      await publish.waiting(wait);
      expect(publish.outcome.state).toBe('waiting');
      await vi.advanceTimersByTimeAsync(2_000);
    }
    await publish.done;
    expect(publish.outcome.error).toMatchObject({ code: FENCE_CODE });
    lease.release();
    await Promise.all(shares);
  });

  it('does not stage over a share that landed while it waited', async () => {
    const { agent, store, graphManager, stage, head, input } = await node();
    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(agent, SCOPE);
    const publish = stage();
    await publish.waiting();
    // The newer share was prepared before the fence went up, so it still commits under it.
    const newer = { ...input, store, graphManager, shareOperationId: 'newer-share', quads: quads('newer content') };
    await storeKnowledgeAssetOperationPublicQuads(newer);
    await storeKnowledgeAssetWorkspaceHead(newer);
    lease.release();
    await publish.done;
    expect(publish.outcome.error).toMatchObject({ code: FENCE_CODE });
    expect(await head()).toMatchObject({ shareOperationId: 'newer-share' });
  });
});
