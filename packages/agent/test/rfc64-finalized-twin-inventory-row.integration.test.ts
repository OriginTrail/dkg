/**
 * GH#3134 — a member shares an asset on a public graph and a curator publishes it under the
 * member's seal. The member's node then retires its shared-memory copy as a finalized twin. Left
 * in the member's SWM inventory, the asset's row has no shared-memory head to resolve: every later
 * projection of the member's catalog fails, so later shares are never placed. The twin's
 * retirement removes the row and requests the projection, as the publishing node does when its
 * publication is confirmed.
 */
import { createOperationContext } from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';
import { CatalogRepairIntegrityErrorV1 } from '../src/rfc64/catalog-repair-diagnostics-v1.js';
import { rfc64SwmInventoryShadowRuntimeV1 } from '../src/rfc64/swm-inventory-shadow-runtime-v1.js';
import {
  CONTEXT_GRAPH_ID,
  INVENTORY_SCOPE_DIGEST,
  MEMBER,
  asFinalizedPrivateLane,
  asPrivateLane,
  captured,
  causes,
  connectBothWays,
  expireShares,
  finalizationRetiresTwin,
  healCounts,
  holdNextInventorySignature,
  holdNextWalletSignature,
  inventoryRows,
  memberCatalog,
  neverExpires,
  projectionRepair,
  retireTwinOnly,
  share,
  sharedCopy,
  startAgent,
  whenDelivered,
  within,
  writeCuratorPublication,
  stopAgentsAfterEach,
  storeSharedCopy,
} from './support/rfc64-member-share-fixture.js';

stopAgentsAfterEach();

describe('a member asset that a curator publishes (GH#3134)', () => {
  it('leaves the member inventory with its twin, so later shares place, and receivers apply the removal', async () => {
    const receiver = await startAgent('finalized-twin-receiver');
    const member = await startAgent('finalized-twin-member', [receiver.peerId]);
    await connectBothWays(member, receiver);

    const a = await share(member, 1n, 'member-asset-a');
    expect(inventoryRows(member)).toEqual([a.kaUal]);
    expect(memberCatalog(member)).toMatchObject({ catalogVersion: '1', inventoryRowCount: '1' });
    await whenDelivered(member, receiver);
    expect(memberCatalog(receiver)).toMatchObject({ inventoryRowCount: '1' });

    // The curator publishes A under the member's seal. Its finalization reaches the member's node,
    // which retires its shared-memory copy of A as a byte-identical finalized twin.
    await writeCuratorPublication(member, a);
    await finalizationRetiresTwin(member, a);
    await member.awaitInFlightRfc64SwmInventoryObserversV1();

    expect(inventoryRows(member)).toEqual([]);
    expect(memberCatalog(member)).toMatchObject({ catalogVersion: '2', inventoryRowCount: '0' });
    expect(projectionRepair(member)).toMatchObject({ outcome: 'reconciled', consecutiveFailures: 0 });
    // A receiver applies the successor that no longer lists A.
    await whenDelivered(member, receiver);
    expect(memberCatalog(receiver)).toMatchObject({
      currentCatalogHeadDigest: memberCatalog(member)!.currentCatalogHeadDigest,
      inventoryRowCount: '0',
    });

    const b = await share(member, 2n, 'member-asset-b');
    expect(inventoryRows(member)).toEqual([b.kaUal]);
    expect(memberCatalog(member)).toMatchObject({ catalogVersion: '3', inventoryRowCount: '1' });
    expect(projectionRepair(member)).toMatchObject({ outcome: 'reconciled', consecutiveFailures: 0 });
    // No projection failed, so nothing was swept.
    expect(healCounts(member)).toBeUndefined();
    await whenDelivered(member, receiver);
    expect(memberCatalog(receiver)).toMatchObject({
      currentCatalogHeadDigest: memberCatalog(member)!.currentCatalogHeadDigest,
      inventoryRowCount: '1',
    });
  }, 120_000);

  it('sweeps a row left behind with its retired twin out at the next projection, so later shares place', async () => {
    const member = await startAgent('finalized-twin-heal');
    const a = await share(member, 1n, 'member-asset-a');
    const catalogWithA = memberCatalog(member);
    expect(catalogWithA).toMatchObject({ catalogVersion: '1', inventoryRowCount: '1' });

    // A node before this change retired the twin and kept A's row.
    await writeCuratorPublication(member, a);
    await expect(retireTwinOnly(member, a)).resolves.toBe('retired');
    expect(inventoryRows(member)).toEqual([a.kaUal]);
    const infos = captured(member, 'info');

    // The next projection fails on A's row, sweeps it out and runs again: B is placed.
    const b = await share(member, 2n, 'member-asset-b');
    expect(inventoryRows(member)).toEqual([b.kaUal]);
    expect(memberCatalog(member)).toMatchObject({ inventoryRowCount: '1' });
    expect(memberCatalog(member)?.currentCatalogHeadDigest).not.toBe(catalogWithA?.currentCatalogHeadDigest);
    expect(projectionRepair(member)).toMatchObject({ outcome: 'reconciled', consecutiveFailures: 0 });
    expect(healCounts(member)).toEqual({ finalizedRowHealPasses: 1, finalizedRowsHealed: 1 });
    expect(infos.filter((line) => /removed 1 row\(s\) of finalized assets/u.test(line))).toHaveLength(1);
  }, 120_000);

  it.each(['failed', 'existing'] as const)('keeps a retired row owed after a %s removal result and retries the unchanged head', async status => {
    const member = await startAgent(`finalized-twin-heal-${status}`);
    const asset = await share(member, 1n, 'member-asset-a');
    const catalog = memberCatalog(member);
    await writeCuratorPublication(member, asset);
    await expect(retireTwinOnly(member, asset)).resolves.toBe('retired');
    const warnings = captured(member, 'warn');
    const removal = vi.spyOn(member, 'removeRfc64SwmAuthorInventoryRowV1').mockResolvedValue({
      status, action: 'remove', attempts: 1, headObjectDigest: null, error: status === 'failed' ? 'signer unavailable' : null,
    });
    const project = () => member.reconcileRfc64PublicCatalogFromSwmInventoryV1({ contextGraphId: CONTEXT_GRAPH_ID, authorAddress: MEMBER });
    await expect(project()).rejects.toBeInstanceOf(Error);
    expect(removal).toHaveBeenCalledOnce();
    expect(inventoryRows(member)).toEqual([asset.kaUal]);
    expect(memberCatalog(member)).toEqual(catalog);
    expect(healCounts(member)).toEqual({ finalizedRowHealPasses: 1, finalizedRowsHealed: 0 });
    if (status === 'existing') expect(warnings.some(line => line.includes('Unexpected inventory removal status: existing'))).toBe(true);
    removal.mockRestore();
    await project();
    expect(inventoryRows(member)).toEqual([]);
    expect(memberCatalog(member)).toMatchObject({ inventoryRowCount: '0' });
    expect(healCounts(member)).toEqual({ finalizedRowHealPasses: 2, finalizedRowsHealed: 1 });
  }, 120_000);

  it('retries projection after a competing removal wins without crediting an absent row as healed', async () => {
    const member = await startAgent('finalized-twin-heal-absent');
    const asset = await share(member, 1n, 'member-asset-a');
    await writeCuratorPublication(member, asset);
    await expect(retireTwinOnly(member, asset)).resolves.toBe('retired');
    const remove = member.removeRfc64SwmAuthorInventoryRowV1.bind(member);
    const removal = vi.spyOn(member, 'removeRfc64SwmAuthorInventoryRowV1').mockImplementationOnce(async params => {
      expect((await remove(params)).status).toBe('applied'); // Another caller wins the exact row.
      const raced = await remove(params);
      expect(raced.status).toBe('absent');
      return raced;
    });
    await member.reconcileRfc64PublicCatalogFromSwmInventoryV1({ contextGraphId: CONTEXT_GRAPH_ID, authorAddress: MEMBER });
    expect(removal).toHaveBeenCalledOnce();
    expect(inventoryRows(member)).toEqual([]);
    expect(memberCatalog(member)).toMatchObject({ inventoryRowCount: '0' });
    expect(healCounts(member)).toEqual({ finalizedRowHealPasses: 1, finalizedRowsHealed: 0 });
  }, 120_000);

  it('takes an expired share out with the next one, which reaches the members, and they drop the old copy', async () => {
    const receiver = await startAgent('expired-share-receiver');
    const member = await startAgent('expired-share-member', [receiver.peerId]);
    await connectBothWays(member, receiver);
    const a = await share(member, 1n, 'member-asset-a');
    await whenDelivered(member, receiver);
    expect(await sharedCopy(receiver, a)).toBe(true);

    // The share is older than the limit; nobody ever published it.
    await expect(expireShares(member)).resolves.toBe(1);
    expect(await sharedCopy(member, a)).toBe(false);
    expect(inventoryRows(member)).toEqual([a.kaUal]);

    const b = await share(member, 2n, 'member-asset-b');
    expect(inventoryRows(member)).toEqual([b.kaUal]);
    expect(projectionRepair(member)).toMatchObject({ outcome: 'reconciled', consecutiveFailures: 0 });
    expect(healCounts(member)).toEqual({ finalizedRowHealPasses: 1, finalizedRowsHealed: 1 });
    await whenDelivered(member, receiver);
    expect(memberCatalog(receiver)).toMatchObject({
      currentCatalogHeadDigest: memberCatalog(member)!.currentCatalogHeadDigest,
      inventoryRowCount: '1',
    });
    expect(await sharedCopy(receiver, b)).toBe(true);
    expect(await sharedCopy(receiver, a)).toBe(false);
  }, 120_000);

  it.each([
    ['unregistered', { projectionTargetPolicy: 'exact-replacement', acceptsFinalizedVmRepair: false }],
    ['registered', { projectionTargetPolicy: 'monotonic-union', acceptsFinalizedVmRepair: true }],
  ])('takes an expired share out of the list of a private graph, too (%s)', async (kind, fields) => {
    const member = await startAgent(`expired-share-private-${kind}`);
    const lane = asPrivateLane(member, fields);
    const a = await share(member, 1n, 'member-asset-a', '1', true, 'ownerOnly');
    await expect(expireShares(member)).resolves.toBe(1);
    const b = await share(member, 2n, 'member-asset-b', '1', true, 'ownerOnly');
    lane.mockRestore();
    expect(inventoryRows(member)).toEqual([b.kaUal]);
    expect(a.kaUal).not.toBe(b.kaUal);
    expect(healCounts(member)).toMatchObject({ finalizedRowsHealed: 1 });
  }, 120_000);

  it('lists the other shares of an author who also shared private content only', async () => {
    const member = await startAgent('private-only-share');
    const hidden = await share(member, 1n, 'member-asset-hidden', '1', true, 'public', true);
    const b = await share(member, 2n, 'member-asset-b');
    expect(inventoryRows(member)).toEqual([hidden.kaUal, b.kaUal]);
    expect(memberCatalog(member)).toMatchObject({ inventoryRowCount: '1' });
    expect(projectionRepair(member)).toMatchObject({ outcome: 'reconciled', consecutiveFailures: 0 });
  }, 120_000);

  it('stalls on a row with no shared-memory copy and no finalized asset where shares do not expire, once per head', async () => {
    const member = await startAgent('finalized-twin-heal-unfinalized');
    neverExpires(member);
    const a = await share(member, 1n, 'member-asset-a');
    const catalogWithA = memberCatalog(member);
    // A's shared copy goes, and nothing finalized A.
    await member.retireFinalizedSwmTwinCandidate({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: a.kaUal,
      swmGraph: '',
      agentAddress: MEMBER,
      kaNumber: 1n,
    }, createOperationContext('share'));

    // A later share is never placed: every projection of the whole catalog fails on A's row.
    const b = await share(member, 2n, 'member-asset-b');
    expect(memberCatalog(member)).toEqual(catalogWithA);
    expect(projectionRepair(member)).toMatchObject({ outcome: 'failed', diagnostic: { kind: 'integrity' } });
    expect(projectionRepair(member)!.nextAttemptAtMs).not.toBeNull();
    const failure = await member.reconcileRfc64PublicCatalogFromSwmInventoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      authorAddress: MEMBER,
    }).then(() => null, (error: unknown) => error);
    expect(causes(failure).some((cause) => cause instanceof CatalogRepairIntegrityErrorV1
      && /workspace head differs/u.test(cause.message))).toBe(true);

    // The sweep kept both rows, and did not run again on the same inventory head.
    expect(inventoryRows(member)).toEqual([a.kaUal, b.kaUal].sort());
    expect(healCounts(member)).toEqual({ finalizedRowHealPasses: 1, finalizedRowsHealed: 0 });
  }, 120_000);

  it('removes the row a pending share observer commits after the twin of its version was retired', async () => {
    const member = await startAgent('finalized-twin-pending-v2');
    await share(member, 1n, 'member-asset-a');

    // Version 2's observer has prepared its row and waits for its signature.
    const held = holdNextInventorySignature(member);
    const a2 = await share(member, 1n, 'member-asset-a', '2', false);
    await held.entered;
    expect(inventoryRows(member)).toEqual([a2.kaUal]);
    // No projection, and so no sweep, runs until both settle: only the retirement may take the row.
    const projections = vi.spyOn(member, 'requestRfc64SwmCatalogProjectionV1').mockReturnValue(true);
    const removals = vi.spyOn(member, 'removeRfc64SwmAuthorInventoryRowV1');
    await writeCuratorPublication(member, a2);
    await finalizationRetiresTwin(member, a2);
    held.release();
    await member.awaitInFlightRfc64SwmInventoryObserversV1();

    // It read the row the observer committed after it, and removed that version once.
    expect(inventoryRows(member)).toEqual([]);
    expect(removals.mock.calls.map(([call]) => call.expectedRow.assertionVersion)).toEqual(['2']);
    projections.mockRestore();
    const b = await share(member, 2n, 'member-asset-b');
    expect(inventoryRows(member)).toEqual([b.kaUal]);
    expect(projectionRepair(member)).toMatchObject({ outcome: 'reconciled', inventoryRowCount: '1' });
    expect(healCounts(member)).toBeUndefined();
  }, 120_000);

  it('removes a first share\'s row that its observer commits after the twin was retired', async () => {
    const member = await startAgent('finalized-twin-pending-first');
    const held = holdNextInventorySignature(member);
    const a = await share(member, 1n, 'member-asset-a', '1', false);
    await held.entered;
    // Nothing is in the inventory yet: the row is still on its way.
    expect(inventoryRows(member)).toEqual([]);
    // No projection, and so no sweep, runs until both settle: only the retirement may take the row.
    const projections = vi.spyOn(member, 'requestRfc64SwmCatalogProjectionV1').mockReturnValue(true);
    const removals = vi.spyOn(member, 'removeRfc64SwmAuthorInventoryRowV1');
    await writeCuratorPublication(member, a);
    await finalizationRetiresTwin(member, a);
    held.release();
    await member.awaitInFlightRfc64SwmInventoryObserversV1();

    // The pending write kept the retirement from skipping it: it waited, read the row, removed it.
    expect(inventoryRows(member)).toEqual([]);
    expect(removals.mock.calls.map(([call]) => call.expectedRow.assertionVersion)).toEqual(['1']);
    projections.mockRestore();
    const b = await share(member, 2n, 'member-asset-b');
    expect(inventoryRows(member)).toEqual([b.kaUal]);
    expect(projectionRepair(member)).toMatchObject({ outcome: 'reconciled', inventoryRowCount: '1' });
    expect(healCounts(member)).toBeUndefined();
  }, 120_000);

  it('stops a sweep cancelled while its removal waits on the signer, frees the inventory and commits nothing late', async () => {
    const member = await startAgent('finalized-twin-heal-cancelled');
    const a = await share(member, 1n, 'member-asset-a');
    await writeCuratorPublication(member, a);
    await expect(retireTwinOnly(member, a)).resolves.toBe('retired');

    // The author's key signs the sweep's removal and does not answer.
    const signature = holdNextWalletSignature();
    const controller = new AbortController();
    const reconcile = member.reconcileRfc64PublicCatalogFromSwmInventoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      authorAddress: MEMBER,
      signal: controller.signal,
    }).then(() => null, (error: unknown) => error);
    await signature.entered;
    const reason = new Error('reconciliation cancelled');
    controller.abort(reason);
    await expect(within(reconcile, 10_000)).resolves.toBe(reason);

    // The author's inventory is free again, and the late signature commits nothing.
    await expect(within(rfc64SwmInventoryShadowRuntimeV1(member).runScopeExclusive(
      `${INVENTORY_SCOPE_DIGEST}\n${MEMBER}`,
      async () => 'free',
    ), 10_000)).resolves.toBe('free');
    signature.release();
    await member.awaitInFlightRfc64SwmInventoryObserversV1();
    expect(inventoryRows(member)).toEqual([a.kaUal]);
    signature.restore();
  }, 120_000);

  it('keeps a finalized row without its shared copy on a finalized private lane when another row fails the projection', async () => {
    const member = await startAgent('finalized-twin-private-heal');
    neverExpires(member);
    const a = await share(member, 1n, 'member-asset-a');
    const x = await share(member, 2n, 'member-asset-x');
    // A is finalized and its shared copy retired; X's shared copy is gone and nothing finalized X.
    await writeCuratorPublication(member, a);
    await expect(retireTwinOnly(member, a)).resolves.toBe('retired');
    await member.retireFinalizedSwmTwinCandidate({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: x.kaUal,
      swmGraph: '',
      agentAddress: MEMBER,
      kaNumber: 2n,
    }, createOperationContext('share'));

    // On a finalized private lane A resolves from its verified copy, and X fails the projection.
    const lane = asFinalizedPrivateLane(member);
    const failure = await member.reconcileRfc64PublicCatalogFromSwmInventoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      authorAddress: MEMBER,
    }).then(() => null, (error: unknown) => error);
    lane.mockRestore();
    expect(causes(failure).some((cause) => cause instanceof CatalogRepairIntegrityErrorV1)).toBe(true);

    // That lane keeps its rows: nothing went, and A's row stays.
    expect(inventoryRows(member)).toEqual([a.kaUal, x.kaUal].sort());
    expect(healCounts(member)).toMatchObject({ finalizedRowsHealed: 0 });
  }, 120_000);

  it('keeps the row on a lane whose catalog places finalized assets', async () => {
    const member = await startAgent('finalized-twin-private-lane');
    const a = await share(member, 1n, 'member-asset-a');
    await writeCuratorPublication(member, a);
    await expect(retireTwinOnly(member, a)).resolves.toBe('retired');

    // A finalized private graph's lane, as the publishing node sees it: its rows stay.
    type LaneDecision = { status: string; lane?: Record<string, unknown> };
    const lanes = member as unknown as {
      resolveRfc64CatalogAuthoringLaneDecisionV1: (contextGraphId: string, subGraphName: string | null) => LaneDecision;
    };
    const decide = lanes.resolveRfc64CatalogAuthoringLaneDecisionV1.bind(member);
    const lane = vi.spyOn(lanes, 'resolveRfc64CatalogAuthoringLaneDecisionV1')
      .mockImplementation((contextGraphId, subGraphName) => {
        const decision = decide(contextGraphId, subGraphName);
        return decision.status !== 'active' ? decision
          : { ...decision, lane: { ...decision.lane, acceptsFinalizedVmRepair: true } };
      });
    await member.retireLegacySwmAfterVerifiedVmTwin({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: a.kaUal,
      assertionVersion: a.assertionVersion,
    });
    await member.awaitInFlightRfc64SwmInventoryObserversV1();
    expect(lane).toHaveBeenCalled();
    lane.mockRestore();
    expect(inventoryRows(member)).toEqual([a.kaUal]);
  }, 120_000);

  it('logs a removal that fails, and the twin retirement goes on', async () => {
    const member = await startAgent('finalized-twin-removal-failure');
    const a = await share(member, 1n, 'member-asset-a');
    await writeCuratorPublication(member, a);
    await expect(retireTwinOnly(member, a)).resolves.toBe('retired');
    const warnings: string[] = [];
    const log = (member as unknown as { log: { warn: (ctx: unknown, message: string) => void } }).log;
    vi.spyOn(log, 'warn').mockImplementation((_ctx, message) => { warnings.push(message); });
    const retire = () => member.retireLegacySwmAfterVerifiedVmTwin({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: a.kaUal,
      assertionVersion: a.assertionVersion,
    });

    const removal = vi.spyOn(member, 'removeRfc64SwmAuthorInventoryConfirmedRowV1')
      .mockRejectedValueOnce(new Error('inventory write refused'));
    await expect(retire()).resolves.toBeUndefined();
    await member.awaitInFlightRfc64SwmInventoryObserversV1();
    expect(removal).toHaveBeenCalledOnce();
    expect(inventoryRows(member)).toEqual([a.kaUal]);

    const lanes = member as unknown as { resolveRfc64CatalogAuthoringLaneDecisionV1: () => unknown };
    vi.spyOn(lanes, 'resolveRfc64CatalogAuthoringLaneDecisionV1').mockImplementationOnce(() => {
      throw new Error('lane unreadable');
    });
    await expect(retire()).resolves.toBeUndefined();
    await member.awaitInFlightRfc64SwmInventoryObserversV1();
    expect(inventoryRows(member)).toEqual([a.kaUal]);
    expect(warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/remove failed after the user operation committed: inventory write refused/u),
      expect.stringMatching(/not removed: lane unreadable/u),
    ]));

    // The next retirement of the same twin removes the row.
    await retire();
    await member.awaitInFlightRfc64SwmInventoryObserversV1();
    expect(inventoryRows(member)).toEqual([]);
  }, 120_000);

  it('leaves a newer share of the asset in place', async () => {
    const member = await startAgent('finalized-twin-newer-share');
    const a = await share(member, 1n, 'member-asset-a', '2');
    // A finalization of an older version retires no twin of version 2, and no row.
    await member.retireLegacySwmAfterVerifiedVmTwin({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: a.kaUal,
      assertionVersion: '1',
    });
    await member.awaitInFlightRfc64SwmInventoryObserversV1();
    expect(inventoryRows(member)).toEqual([a.kaUal]);
    expect(memberCatalog(member)).toMatchObject({ inventoryRowCount: '1' });
  }, 120_000);
});

describe('a publish that the chain refuses', () => {
  it('holds up no later share of its author after its copy took the place of the share', async () => {
    const receiver = await startAgent('refused-publish-receiver');
    const author = await startAgent('refused-publish-author', [receiver.peerId]);
    await connectBothWays(author, receiver);
    const a = await share(author, 1n, 'asset-a');
    await whenDelivered(author, receiver);

    // The node confirmed its own publish of A: the head names the copy it confirmed. Nothing else
    // followed, so the author's row goes on naming the share.
    await storeSharedCopy(author, a, 'copy-confirmed-for-the-publish');

    const b = await share(author, 2n, 'asset-b');
    expect(inventoryRows(author)).toEqual([a.kaUal, b.kaUal].sort());
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled', consecutiveFailures: 0 });
    // Nothing was wrong with A's row, so no sweep looked at it.
    expect(healCounts(author)).toBeUndefined();
    await whenDelivered(author, receiver);
    expect(memberCatalog(receiver)).toMatchObject({
      currentCatalogHeadDigest: memberCatalog(author)!.currentCatalogHeadDigest,
      inventoryRowCount: '2',
    });
    expect(await sharedCopy(receiver, b)).toBe(true);
  }, 120_000);
});
