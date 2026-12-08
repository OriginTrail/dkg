// SPDX-License-Identifier: Apache-2.0
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildAssertionSealQuads, contextGraphAssertionUri, contextGraphMetaUri,
  createOperationContext, computeSwmAuthorInventoryScopeDigestV1,
} from '@origintrail-official/dkg-core';
import { StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { SwmInventoryWriteFailure } from '../src/internal/swm-inventory-write.js';
import {
  AUTHOR, AUTHOR_WALLET, CONTEXT_GRAPH_ID as CG, NETWORK_ID, PROJECTION_QUADS,
  authorSealV1, assertionSealV1, seedDurableWorkspaceAssetV1, startRepairAgentV1, tempDirs, agents,
} from './support/rfc64-local-catalog-repair-fixture.js';

const FENCED = Object.freeze({ mode: 'catalog', killSwitchActive: false, active: false,
  authoringAllowed: false, reconciliationLane: 'disabled' });
const scope = { inventoryScopeDigest: computeSwmAuthorInventoryScopeDigestV1({
  networkId: NETWORK_ID, contextGraphId: CG, governanceChainId: null, governanceContractAddress: null,
  ownershipTransitionDigest: null, subGraphName: null, authorAddress: AUTHOR, era: '0',
}), authorAddress: AUTHOR } as const;

function queue(agent: DKGAgent) { return (agent as any).rfc64PersistenceV1.owedShareInventories; }
async function stop(agent: DKGAgent) { await agent.stop(); agents.splice(agents.indexOf(agent), 1); }
async function start(dataDir: string, fenced = true) {
  const agent = await startRepairAgentV1({ name: 'ordinary-observation', dataDir, storePath: join(dataDir, 'store'),
    beforeStart: agent => {
      vi.spyOn(agent, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
      if (fenced) {
        agent.resolveRfc64CatalogReceiverAuthorityV1 = () => FENCED as any;
        vi.spyOn(agent, 'rfc64CatalogAuthorityRefreshFailureReasonV1').mockReturnValue('registered-authority-unfinalized');
      }
    } });
  agent.acceptOpenContextGraphPolicyV1({ networkId: NETWORK_ID, contextGraphId: CG, ownerAddress: AUTHOR });
  await agent.whenRfc64CatalogResponsibilitiesIdleV1();
  return agent;
}
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), 'dkg-ordinary-observation-')); tempDirs.push(dir); return dir;
}
async function draft(agent: DKGAgent, name = 'ordinary', number = 200n) {
  const publisher = (agent as any).publisher;
  await publisher.assertionCreate(CG, name, AUTHOR_WALLET.address);
  await publisher.assertionWrite(CG, name, AUTHOR_WALLET.address, PROJECTION_QUADS);
  const seal = assertionSealV1(await authorSealV1(number));
  await publisher.materializeCanonicalWorkingMemory(CG, seal.kaUal, seal.assertionVersion, PROJECTION_QUADS);
  await agent.store.insert(buildAssertionSealQuads({ ...seal,
    assertionUri: contextGraphAssertionUri(CG, AUTHOR_WALLET.address, name), metaGraph: contextGraphMetaUri(CG),
    kaUal: seal.kaUal!, reservedKaId: seal.reservedKaId!, contentScopeVersion: 2,
    assertionVersion: seal.assertionVersion!, publicTripleCount: seal.publicTripleCount!, privateTripleCount: 0,
  }));
  return { publisher, promote: () => publisher.assertionPromote(CG, name, AUTHOR_WALLET.address) };
}

describe('ordinary SWM observation survives process ownership loss', () => {
  it.each(['before-observation', 'transient-backoff', 'after-CAS-before-ack'] as const)(
    'recovers %s without another inventory mutation or publication', async crashPoint => {
      const dir = await directory();
      const author = await start(dir);
      const f = await draft(author);
      await f.promote();
      const [marker] = queue(author).list();
      expect(marker).toMatchObject({ version: 2, assertionCoordinate: 'ordinary', authorAddress: AUTHOR });
      expect(author.readRfc64SwmAuthorInventorySnapshotV1(scope)).toBeNull();
      let committed: ReturnType<DKGAgent['readRfc64SwmAuthorInventorySnapshotV1']>;
      if (crashPoint !== 'before-observation') {
        delete (author as any).resolveRfc64CatalogReceiverAuthorityV1;
        if (crashPoint === 'transient-backoff') {
          vi.spyOn(author, 'tryCommitRfc64SwmAuthorInventoryV1').mockRejectedValue(new SwmInventoryWriteFailure(
            'preparation-read', null, new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'ordinary-observation',
              { storeOperation: 'query' })));
        } else {
          const drain = author.drainRfc64OwedShareInventoryV1.bind(author);
          vi.spyOn(author, 'drainRfc64OwedShareInventoryV1').mockImplementation(async (...args) => {
            await drain(...args);
            // The process loses ownership before it can acknowledge and unlink the marker.
            return 'waiting';
          });
        }
        const writer = vi.spyOn(author, 'drainRfc64OwedShareInventoryV1');
        author.requestRfc64OwedShareInventoryDrainV1();
        await vi.waitFor(() => expect(writer).toHaveBeenCalled());
        await Promise.allSettled(writer.mock.results.map(result => result.value));
        committed = author.readRfc64SwmAuthorInventorySnapshotV1(scope);
        if (crashPoint === 'after-CAS-before-ack') expect(committed?.rows).toHaveLength(1);
        else expect(committed).toBeNull();
      }
      expect(queue(author).list()).toEqual([marker]);
      await stop(author);
      const restarted = await start(dir);
      expect(queue(restarted).list()).toEqual([marker]);
      const publish = vi.spyOn((restarted as any).publisher, 'publish');
      const writer = vi.spyOn(restarted, 'tryCommitRfc64SwmAuthorInventoryV1');
      delete (restarted as any).resolveRfc64CatalogReceiverAuthorityV1;
      restarted.requestRfc64OwedShareInventoryDrainV1();
      await vi.waitFor(() => expect(queue(restarted).list()).toEqual([]), { timeout: 10_000 });
      const recovered = restarted.readRfc64SwmAuthorInventorySnapshotV1(scope)!;
      expect(recovered.rows).toMatchObject([{ assertionCoordinate: 'ordinary', shareOperationId: marker.shareOperationId }]);
      expect(publish).not.toHaveBeenCalled();
      if (crashPoint === 'after-CAS-before-ack') {
        expect(recovered.head.objectDigest).toBe(committed!.head.objectDigest);
        expect(await writer.mock.results.at(-1)!.value).toMatchObject({ status: 'existing' });
      }
      restarted.requestRfc64OwedShareInventoryDrainV1();
      await restarted.awaitInFlightRfc64SwmInventoryObserversV1();
      expect(restarted.readRfc64SwmAuthorInventorySnapshotV1(scope)!.head.objectDigest).toBe(recovered.head.objectDigest);
      await stop(restarted);
      const again = await start(dir);
      expect(queue(again).list()).toEqual([]);
      expect(again.readRfc64SwmAuthorInventorySnapshotV1(scope)!.head.objectDigest).toBe(recovered.head.objectDigest);
    }, 30_000);

  it.each(['durable', 'ephemeral', 'stamp-failure'] as const)('selects one post-commit owner for %s shares', async mode => {
    const author = mode === 'ephemeral'
      ? await DKGAgent.create({ name: 'ephemeral-observation', listenHost: '127.0.0.1', listenPort: 0,
        bootstrapPeers: [], nodeRole: 'edge',
        syncSharedMemoryOnConnect: false, syncReconcilerEnabled: false, vmReconcilerEnabled: false,
        syncOnConnectEnabled: false, durableSyncEnabled: false, agentProfileHeartbeatMs: 0 })
      : await start(await directory());
    if (mode === 'ephemeral') { agents.push(author); await author.start(); }
    const f = await draft(author);
    // The already-finalized fixture supplies the seal; exercise real publisher and post-commit handoff.
    vi.spyOn(author as any, 'prepareAtomicAssertionShare').mockResolvedValue(undefined);
    vi.spyOn(author as any, 'resolveWorkspaceGossipSigningAgent').mockResolvedValue(undefined);
    vi.spyOn(author as any, 'buildCuratorAckConfirmer').mockResolvedValue(undefined);
    vi.spyOn(author as any, 'resolveWorkspaceRecipientsGated').mockResolvedValue({ requiresEncryption: false, recipients: [] });
    vi.spyOn(author as any, 'publishWorkspaceGossip').mockResolvedValue(undefined);
    const observer = vi.spyOn(author, 'scheduleRfc64SwmInventoryObserverV1').mockImplementation(() => undefined);
    const wake = vi.spyOn(author, 'requestRfc64OwedShareInventoryDrainV1');
    const stamp = vi.spyOn(author as any, '_stampSwmPointer');
    if (mode === 'stamp-failure') stamp.mockRejectedValueOnce(new Error('pointer unavailable'));
    const promotion = author.assertion.promote(CG, 'ordinary', { agentAddress: AUTHOR_WALLET.address, accessPolicy: 'public' });
    if (mode === 'stamp-failure') await expect(promotion).rejects.toMatchObject({ code: 'PROMOTE_POST_COMMIT_FAILURE' });
    else await promotion;
    expect(stamp).toHaveBeenCalledOnce();
    expect(await f.publisher.hasSwmShareComplete(CG, 'ordinary', AUTHOR_WALLET.address)).toBe(true);
    if (mode === 'ephemeral') {
      expect(observer).toHaveBeenCalledOnce();
      expect(wake).not.toHaveBeenCalled();
    } else {
      expect(observer).not.toHaveBeenCalled();
      expect(wake).toHaveBeenCalledTimes(2); // retained before commit, promptly woken again afterwards
      expect(queue(author).list()).toHaveLength(1);
    }
  }, 30_000);

  it('retains an interrupted precommit intent across restart without signing until the share commits', async () => {
    const dir = await directory(); const author = await start(dir);
    const f = await draft(author);
    const retain = author.retainPreparedSwmObservationV1.bind(author);
    vi.spyOn(author, 'retainPreparedSwmObservationV1').mockImplementation(async prepared => {
      await retain(prepared); throw new Error('interrupted before SWM');
    });
    await expect(f.promote()).rejects.toThrow('interrupted before SWM');
    const [marker] = queue(author).list(); expect(marker).toBeDefined();
    await stop(author);
    const restarted = await start(dir, false);
    expect(await restarted.drainRfc64OwedShareInventoryV1(marker, createOperationContext('system'))).toBe('waiting');
    expect(queue(restarted).list()).toEqual([marker]);
    expect(restarted.readRfc64SwmAuthorInventorySnapshotV1(scope)).toBeNull();
    await (restarted as any).publisher.assertionPromote(CG, 'ordinary', AUTHOR_WALLET.address);
    restarted.requestRfc64OwedShareInventoryDrainV1();
    await vi.waitFor(() => expect(queue(restarted).list()).toEqual([]), { timeout: 10_000 });
    expect(restarted.readRfc64SwmAuthorInventorySnapshotV1(scope)?.rows[0]?.shareOperationId).toBe(marker.shareOperationId);
  }, 30_000);

  it('rechecks committed evidence when promotion and reopening win between its head and intent reads', async () => {
    const author = await start(await directory()); const f = await draft(author); await f.promote();
    const [marker] = queue(author).list();
    await author.assertion.pullFrom(CG, 'ordinary', 'swm', { agentAddress: AUTHOR_WALLET.address });
    delete (author as any).resolveRfc64CatalogReceiverAuthorityV1;
    const writer = vi.spyOn(author, 'tryCommitRfc64SwmAuthorInventoryV1').mockResolvedValueOnce({ status: 'uncommitted' });
    expect(await author.drainRfc64OwedShareInventoryV1(marker, createOperationContext('system'))).toBe('written');
    expect(writer).toHaveBeenCalledTimes(2);
    expect(author.readRfc64SwmAuthorInventorySnapshotV1(scope)?.rows[0]?.shareOperationId).toBe(marker.shareOperationId);
  }, 30_000);

  it.each(['remote-capture', 'legacy'] as const)('does not infer local inventory ownership for %s after restart', async mode => {
    const dir = await directory(); const author = await start(dir);
    const f = await draft(author);
    if (mode === 'legacy') vi.spyOn(author, 'requiresRfc64ShareInventoryV1').mockReturnValue(false);
    await f.publisher.assertionPromote(CG, 'ordinary', AUTHOR_WALLET.address, { localOnly: mode === 'remote-capture' });
    expect(queue(author).list()).toEqual([]);
    await stop(author);
    const restarted = await start(dir, false);
    expect(queue(restarted).list()).toEqual([]);
    expect(restarted.readRfc64SwmAuthorInventorySnapshotV1(scope)).toBeNull();
  }, 30_000);

  it.each(['newer-head', 'public-VM'] as const)('retires an ordinary observation behind %s after restart', async supersession => {
    const dir = await directory(); const author = await start(dir);
    const f = await draft(author); await f.promote();
    const [marker] = queue(author).list();
    if (supersession === 'newer-head') {
      await seedDurableWorkspaceAssetV1(author, 'newer', 200n, 'public', { seal: await authorSealV1(200n, '2') });
    }
    await stop(author);
    const restarted = await start(dir);
    expect(queue(restarted).list()).toEqual([marker]);
    if (supersession === 'public-VM') vi.spyOn(restarted as any, 'hasRfc64DurableVmConfirmationV1').mockResolvedValue(true);
    delete (restarted as any).resolveRfc64CatalogReceiverAuthorityV1;
    restarted.requestRfc64OwedShareInventoryDrainV1();
    await vi.waitFor(() => expect(queue(restarted).list()).toEqual([]), { timeout: 10_000 });
    expect(restarted.readRfc64SwmAuthorInventorySnapshotV1(scope)).toBeNull();
  }, 30_000);

  it('refuses a permanent signer failure before commit, and does not infer obligations from stored remote content', async () => {
    const dir = await directory(); const author = await start(dir);
    const f = await draft(author);
    vi.spyOn(author, 'createRfc64CatalogAuthorSignerV1').mockImplementation(() => { throw new Error('author unavailable'); });
    await expect(f.promote()).rejects.toMatchObject({ code: 'KA_SHARE_INVENTORY_SIGNER_UNAVAILABLE' });
    expect(queue(author).list()).toEqual([]);
    expect(await f.publisher.hasSwmShareComplete(CG, 'ordinary', AUTHOR_WALLET.address)).toBe(false);
    await stop(author);
    const restarted = await start(dir, false);
    expect(queue(restarted).list()).toEqual([]);
    expect(restarted.readRfc64SwmAuthorInventorySnapshotV1(scope)).toBeNull();
  }, 30_000);
});
