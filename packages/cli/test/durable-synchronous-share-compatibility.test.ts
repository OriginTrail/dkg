import { inventoryPersistenceFailure } from '../../agent/src/rfc64/inventory-persistence-failure.js';
import { SwmInventoryWriteFailure } from '../../agent/src/internal/swm-inventory-write.js';
import { resolveRfc64CatalogAuthoringPolicyV1 } from '../../agent/src/rfc64/public-catalog-activation-config-v1.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { durableSynchronousShare } from '../src/daemon/routes/durable-synchronous-share.js';
import { daemonState } from '../src/daemon/state.js';
import { CG, NAME, AUTHOR, lifecycle, setup, serveShares, useInactiveCatalogAuthority } from './_helpers/durable-synchronous-share.js';
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));

afterEach(() => { daemonState.promoteWorkerAvailable = false; });

describe('durable synchronous share: compatibility', () => {
  it('preserves a verified completed pre-intent share as a read-only no-op', async () => {
    const { store, agent } = await setup();
    daemonState.promoteWorkerAvailable = true;
    const original = await agent.assertion.promote(CG, NAME, { agentAddress: AUTHOR });
    await store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: lifecycle,
      predicate: 'http://dkg.io/ontology/promoteOperationIntent' });
    const admission = vi.spyOn(agent.promoteQueue, 'enqueueAndClaim');
    const insert = vi.spyOn(store, 'insert');
    const replace = vi.spyOn(store, 'replaceSubject');
    expect(await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR })).toEqual({
      promotedCount: 0, sealed: true, publishReady: false, shareOperationId: original.shareOperationId,
    });
    expect(admission).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    await store.close();
  });

  it.each(['incomplete', 'changed-content'])('refuses pre-intent %s without admitting replay', async kind => {
    const { store, agent, publisher, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    if (kind === 'incomplete') store.remaining = 1;
    await agent.assertion.promote(CG, NAME, { agentAddress: AUTHOR }).catch(() => undefined);
    await store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: lifecycle,
      predicate: 'http://dkg.io/ontology/promoteOperationIntent' });
    if (kind === 'changed-content') await store.insert([{ graph: finalized.sharedGraphUri,
      subject: 'urn:extra', predicate: 'urn:p', object: '"changed"' }]);
    const admission = vi.spyOn(agent.promoteQueue, 'enqueueAndClaim');
    await expect(durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR })).rejects.toThrow();
    expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(false);
    expect(admission).not.toHaveBeenCalled();
    await store.close();
  });

  it.each(['corrupt-with-wm', 'corrupt-without-wm', 'incomplete-legacy'])('retires stale completion evidence before refusing %s admission', async kind => {
    const { store, agent, publisher, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    await agent.assertion.promote(CG, NAME, { agentAddress: AUTHOR });
    const graph = contextGraphMetaUri(CG);
    const predicate = 'http://dkg.io/ontology/promoteOperationIntent';
    await store.deleteByPattern({ graph, subject: lifecycle, predicate });
    if (kind.startsWith('corrupt')) await store.insert([{ graph, subject: lifecycle, predicate, object: '"not-json"' }]);
    if (kind !== 'corrupt-without-wm') await store.insert([{ graph: finalized.graphUri,
      subject: 'urn:asset', predicate: 'https://schema.org/name', object: '"original"' }]);
    expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(true);
    const admission = vi.spyOn(agent.promoteQueue, 'enqueueAndClaim');
    await expect(durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR })).rejects.toMatchObject({
      code: kind.startsWith('corrupt') ? 'KA_PROMOTE_OPERATION_INTENT_CORRUPT' : 'KA_PROMOTE_RECOVERY_BINDING_CONFLICT',
    });
    // This is the certificate checked by the VM publication full-share gate.
    expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(false);
    expect(admission).not.toHaveBeenCalled();
    expect(await agent.promoteQueue.list()).toEqual([]);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
    await store.close();
  });

  it.each([
    ['legacy', false, false, false], ['catalog', true, false, false],
    ['catalog', false, true, true], ['shadow', false, true, true],
    // A fenced or non-responsible authority cannot open the lane the handoff would wait on.
    ['catalog', false, false, false], ['shadow', false, false, false],
  ])('captures effective %s admission with kill switch %s and authoring allowed %s as inventoryRequired=%s', async (mode, killSwitchActive, authoringAllowed, required) => {
    const { store, agent } = await setup();
    agent.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ mode, killSwitchActive, active: authoringAllowed, authoringAllowed });
    const prepared = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    expect(prepared.recoveryBinding.inventoryRequired).toBe(required);
    await store.close();
  });

  it.each(['catalog', 'shadow'])('completes a private share under the public-only compatibility fallback (%s)', async mode => {
    const { store, agent, finalized } = await setup();
    agent.config = { rfc64CatalogDeploymentProfile: { networkId: 'otp:20430' },
      rfc64CatalogAuthoringPolicy: resolveRfc64CatalogAuthoringPolicyV1({ selectedCatalogAuthoringControls: [], acceptedPolicies: [],
        legacyPublicFallback: { mode: 'all-accepted-public', config: { peers: [], catalogIssuerDelegationExpiresAt: '253402300799000' } } }) };
    agent.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ mode, killSwitchActive: false, active: true, authoringAllowed: true });
    vi.spyOn(agent, 'rfc64PublicCatalogServiceV1', 'get').mockReturnValue({ acceptedPolicySnapshot: () => ({ policy: { accessPolicy: 1 } }) });
    agent.getContextGraphOnChainPolicy = async () => ({ accessPolicy: 1 });
    // The configuration normalizer and public/private lane decision are real;
    // this publisher fixture models accepted authority and transport separately.
    expect(agent.resolveRfc64CatalogAuthoringLaneV1(CG, undefined)).toBeNull();
    const inventory = vi.spyOn(agent, 'commitRfc64SwmAuthorInventoryV1');
    daemonState.promoteWorkerAvailable = true;
    const result = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR });
    expect(result.promotedCount).toBe(1);
    expect((await agent.promoteQueue.list({}))[0]).toMatchObject({ state: 'succeeded', request: { recoveryBinding: { inventoryRequired: false } } });
    expect(inventory).not.toHaveBeenCalled();
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
    await store.close();
  });

  it.each([[null, false], [null, true], [0, false], [0, true]] as const)(
    'requires accepted policy before exempting a public-only share (accepted=%s, authoring allowed=%s)', async (accepted, authoringAllowed) => {
    const { store, agent, finalized } = await setup();
    agent.config = { rfc64CatalogDeploymentProfile: { networkId: 'otp:20430' },
      rfc64CatalogAuthoringPolicy: resolveRfc64CatalogAuthoringPolicyV1({ selectedCatalogAuthoringControls: [], acceptedPolicies: [],
        legacyPublicFallback: { mode: 'all-accepted-public', config: { peers: [], catalogIssuerDelegationExpiresAt: '253402300799000' } } }) };
    agent.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ mode: 'catalog', killSwitchActive: false, active: authoringAllowed, authoringAllowed });
    vi.spyOn(agent, 'rfc64PublicCatalogServiceV1', 'get').mockReturnValue({ acceptedPolicySnapshot: () => accepted === null ? null : { policy: { accessPolicy: accepted } } });
    const request = agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR, accessPolicy: 'ownerOnly' });
    // Missing policy stays a retryable readiness gap; an accepted private policy owes the
    // bound handoff only while the authoring lane can be active.
    if (accepted === null) await expect(request).rejects.toMatchObject({ code: 'PROMOTE_RETRYABLE_FAILURE' });
    else expect((await request).recoveryBinding.inventoryRequired).toBe(authoringAllowed);
    expect(await agent.promoteQueue.list({})).toHaveLength(0);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    expect(await store.countQuads(finalized.graphUri)).toBe(1);
    await store.close();
  });

  it('completes a share with the actual effective kill-switch authority and no inventory obligation', async () => {
    const { store, agent } = await setup();
    // Use the real authority resolver/registry, not the fixture's legacy override.
    delete agent.resolveRfc64CatalogReceiverAuthorityV1;
    agent.config = { nodeRole: 'edge', rfc64CatalogExecutionPlan: {
      killSwitchActive: true, responsibilityDefaultMode: 'catalog', selectedAuthority: {}, contextGraphModes: {},
    } };
    expect(agent.resolveRfc64CatalogReceiverAuthorityV1(CG)).toMatchObject({ killSwitchActive: true, authoringAllowed: false });
    const inventory = vi.spyOn(agent, 'commitRfc64SwmAuthorInventoryV1');
    daemonState.promoteWorkerAvailable = true;
    const result = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR });
    expect(result.promotedCount).toBe(1);
    const jobs = await agent.promoteQueue.list({});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ state: 'succeeded', request: { recoveryBinding: { inventoryRequired: false } } });
    expect(inventory).not.toHaveBeenCalled();
    await store.close();
  });

  it.each(['not-responsible', 'refresh-fenced'] as const)(
    'completes a share whose catalog authority is %s and hands inventory to the detached observer', async authority => {
      const { store, agent, finalized } = await setup();
      useInactiveCatalogAuthority(agent, authority);
      const inventory = vi.spyOn(agent, 'commitRfc64SwmAuthorInventoryV1');
      daemonState.promoteWorkerAvailable = true;
      const result = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR });
      expect(result).toMatchObject({ promotedCount: 1, sealed: true, publishReady: true, shareOperationId: expect.any(String) });
      const jobs = await agent.promoteQueue.list({});
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ state: 'succeeded', request: { recoveryBinding: {
        inventoryRequired: false, intent: { operationId: result.shareOperationId } } } });
      expect(agent.scheduleRfc64SwmInventoryObserverV1).toHaveBeenCalledWith(expect.objectContaining({
        contextGraphId: CG, assertionCoordinate: NAME, shareOperationId: result.shareOperationId,
      }));
      expect(inventory).not.toHaveBeenCalled();
      expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
      await store.close();
    });

  it.each([false, true])('finishes a pre-intent VM no-op with leftover WM=%s', async leftover => {
    const { store, agent, publisher, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    await agent.assertion.promote(CG, NAME, { agentAddress: AUTHOR });
    const vm = finalized.sharedGraphUri.replace('/_shared_memory/', '/_verifiable_memory/');
    await store.insert(finalized.publicQuads.map(q => ({ ...q, graph: vm })));
    await store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: lifecycle, predicate: 'http://dkg.io/ontology/promoteOperationIntent' });
    await store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: lifecycle, predicate: 'http://dkg.io/ontology/memoryLayer' });
    await store.insert([{ graph: contextGraphMetaUri(CG), subject: lifecycle, predicate: 'http://dkg.io/ontology/memoryLayer', object: '"VM"' }]);
    await publisher.clearSwmShareComplete(CG, NAME, AUTHOR);
    if (leftover) await store.insert(finalized.publicQuads.map(q => ({ ...q, graph: finalized.graphUri })));
    const admission = vi.spyOn(agent.promoteQueue, 'enqueueAndClaim');
    const insert = vi.spyOn(store, 'insert');
    const drop = vi.spyOn(store, 'dropGraph');
    const remove = vi.spyOn(store, 'deleteByPattern');
    expect(await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR })).toEqual({ promotedCount: 0, sealed: true, publishReady: false });
    expect(admission).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(await store.countQuads(finalized.graphUri)).toBe(0);
    if (!leftover) { expect(drop).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); }
    expect(await agent.assertion.pullFrom(CG, NAME, 'vm', { agentAddress: AUTHOR })).toMatchObject({ seeded: 1 });
    await store.close();
  });

  it.each(['invalid-vm', 'cleanup-failure'])('refuses a legacy VM success before safe cleanup: %s', async failure => {
    const { store, agent, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    await agent.assertion.promote(CG, NAME, { agentAddress: AUTHOR });
    const vm = finalized.sharedGraphUri.replace('/_shared_memory/', '/_verifiable_memory/');
    await store.insert(finalized.publicQuads.map(q => ({ ...q, graph: vm })));
    await store.insert(finalized.publicQuads.map(q => ({ ...q, graph: finalized.graphUri })));
    await store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: lifecycle, predicate: 'http://dkg.io/ontology/promoteOperationIntent' });
    await store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: lifecycle, predicate: 'http://dkg.io/ontology/memoryLayer' });
    await store.insert([{ graph: contextGraphMetaUri(CG), subject: lifecycle, predicate: 'http://dkg.io/ontology/memoryLayer', object: '"VM"' }]);
    if (failure === 'cleanup-failure') vi.spyOn(store, 'dropGraph').mockRejectedValueOnce(new Error('cleanup unavailable'));
    else await store.insert([{ graph: vm, subject: 'urn:extra', predicate: 'urn:p', object: '"corrupt"' }]);
    await expect(durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR })).rejects.toThrow();
    expect(await store.countQuads(finalized.graphUri)).toBe(1);
    expect(await agent.promoteQueue.list({})).toHaveLength(0);
    await store.close();
  });

  it('refuses the legacy shortcut over HTTP when a bound inventory obligation lost its intent', async () => {
    const { store, agent, publisher, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    agent.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ mode: 'catalog', killSwitchActive: false, active: true, authoringAllowed: true });
    agent.commitRfc64SwmAuthorInventoryV1 = async () => {
      throw new SwmInventoryWriteFailure('inventory-maintenance', null, inventoryPersistenceFailure(new Error('inventory CAS unavailable')));
    };
    const { post, close } = await serveShares(agent);
    try {
      const interrupted = await post(); expect(interrupted.status).toBe(503);
      const failure = await interrupted.json(), original = await agent.promoteQueue.getStatus(failure.recoveryJobId);
      expect(original.state).toBe('failed_retrying');
      expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(true);
      await store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: lifecycle, predicate: 'http://dkg.io/ontology/promoteOperationIntent' });
      const repeated = await post(); expect(repeated.status).toBe(409);
      expect(await repeated.json()).toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryReason: 'share-intent-missing' });
      expect(await agent.promoteQueue.getStatus(original.jobId)).toEqual(original);
      expect(await agent.promoteQueue.list()).toHaveLength(1);
      expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(false);
      await expect(agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME, { agentAddress: AUTHOR })).rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE' });
      expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
      expect(await agent.promoteQueue.clearTerminalJob(original.jobId)).toMatchObject({ outcome: 'rejected' });
    } finally { await close(); await store.close(); }
  });

  it('leaves unknown bound formats untouched and refuses a competing owner', async () => {
    const { serializeJobRecord } = await import('../../publisher/src/async-promote-queue-utils.js');
    const { store, agent } = await setup();
    const bound = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    const q = agent.promoteQueue;
    const request = { contextGraphId: CG, assertionName: NAME, entities: 'all' as const, ...bound };
    const job = await q.enqueueAndClaim(request, 'owner');
    const graph = 'urn:dkg:promote-queue:control-plane';
    const record = serializeJobRecord({ ...job, formatVersion: 5, state: 'queued', lease: undefined }, graph);
    await store.replaceSubject(graph, record.jobRef, record.jobQuads);
    expect(await q.claimNext('future')).toBeNull();
    await expect(q.enqueueAndClaim(request, 'competing')).rejects.toThrow('unreadable');
    await store.close();
  });
});
