// Who carries a catch-up job's durable (VM) plane: the agent's legacy durable
// lane, or the graph's RFC-64 catalog receiver (`catchup-durable-lane.ts`).
// The bridge and worker wiring is covered end to end by the catch-up
// readiness suites; these pin the decisions themselves.
import { describe, expect, it, vi } from 'vitest';
import { createFailedPeerDurableSyncResult, type DurableSyncResult } from '@origintrail-official/dkg-agent';
import { createIncompleteDurableSyncResult } from '@origintrail-official/dkg-agent/dist/sync/durable-progress.js';
import {
  CatchupDurableRequests,
  catalogOwnsDurablePlane,
  legacyDurableSyncAllowed,
} from '../src/catchup-durable-lane.js';
import type { CatchupPlaneNotAttempted } from '../src/catchup-runner.js';

const refused = { kind: 'catchup-plane-not-attempted', reason: 'catalog-authoritative' } as const;

describe('catalogOwnsDurablePlane', () => {
  it('says the catalog owns the VM only while its authority governs the graph and the legacy lane is refused', async () => {
    // The agent refuses the legacy lane for the first two graphs. Only the
    // first one's catalog governs its transport: the second's authority is
    // still resolving (a first subscribe), so nothing delivers its VM yet. The
    // third is a catalog graph that still allows the legacy lane.
    const transportActive = new Map([['cg-catalog', true], ['cg-resolving', false], ['cg-compatible', true]]);
    const transport = vi.fn((id: string) => transportActive.get(id) === true);
    const admission = vi.fn(async (id: string) => id === 'cg-compatible');
    const agent = {
      isRfc64CatalogTransportAuthorityActiveV1: transport,
      canUseLegacyDurableSyncForContextGraphV1: admission,
    };

    expect(await catalogOwnsDurablePlane(agent, 'cg-catalog')).toBe(true);
    expect(await catalogOwnsDurablePlane(agent, 'cg-resolving')).toBe(false);
    expect(await catalogOwnsDurablePlane(agent, 'cg-compatible')).toBe(false);
    expect(transport.mock.calls).toEqual([['cg-catalog'], ['cg-resolving'], ['cg-compatible']]);
    // An inactive catalog settles it without asking about the legacy lane.
    expect(admission.mock.calls).toEqual([['cg-catalog'], ['cg-compatible']]);
  });

  it('keeps the VM plane required on an agent that cannot say whether the catalog governs the graph', async () => {
    const agent = { canUseLegacyDurableSyncForContextGraphV1: async () => false };

    expect(await catalogOwnsDurablePlane(agent, 'cg-catalog')).toBe(false);
  });

  it('decides the legacy lane the way the host bridge does for its sync calls', async () => {
    // An older agent without the canonical decision: its receiver authority
    // decides, and an approved private member keeps the legacy member lane.
    const privateMember = vi.fn(async (id: string) => id === 'cg-private-member');
    const agent = {
      isRfc64CatalogTransportAuthorityActiveV1: () => true,
      resolveRfc64CatalogReceiverAuthorityV1: (id: string) => ({ legacySyncAllowed: id === 'cg-legacy' }),
      rfc64PrivateRootSwmOnLegacyLaneV1: privateMember,
    };

    expect(await legacyDurableSyncAllowed(agent, 'cg-legacy')).toBe(true);
    expect(await legacyDurableSyncAllowed(agent, 'cg-private-member')).toBe(true);
    expect(await legacyDurableSyncAllowed(agent, 'cg-catalog')).toBe(false);
    expect(await catalogOwnsDurablePlane(agent, 'cg-catalog')).toBe(true);
    expect(await catalogOwnsDurablePlane(agent, 'cg-private-member')).toBe(false);
  });
});

describe('CatchupDurableRequests', () => {
  it('passes a refusal through and gives a peer result its private-only count', () => {
    const requests = new CatchupDurableRequests();
    // A host's result crosses a structured clone, so the count can be missing.
    const withoutCount: Partial<DurableSyncResult> = { ...createIncompleteDurableSyncResult(), insertedTriples: 2 };
    delete withoutCount.verifiedPrivateOnlyResponses;
    const withCount = { ...createIncompleteDurableSyncResult(), verifiedPrivateOnlyResponses: 3 };

    expect(requests.record(refused)).toBe(refused);
    expect(requests.record(withoutCount as DurableSyncResult))
      .toEqual({ ...withoutCount, verifiedPrivateOnlyResponses: 0 });
    expect(requests.record(withCount)).toEqual(withCount);
  });

  it('reports the plane as the catalog\'s only after refusals alone, and asks once', async () => {
    const requests = new CatchupDurableRequests();
    requests.record(refused);
    requests.record(refused);
    const catalogOwns = vi.fn(async () => true);

    expect(await requests.report(catalogOwns)).toEqual({ planesNotAttempted: { durable: 'catalog-owned' } });
    expect(catalogOwns).toHaveBeenCalledOnce();
  });

  it.each([
    ['no durable request was made', []],
    ['a peer ran the plane', [refused, createIncompleteDurableSyncResult()]],
    ['a peer failed in transport', [refused, createFailedPeerDurableSyncResult()]],
    ['the only refusal was for another reason', [{ kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused' }]],
  ] as Array<[string, Array<DurableSyncResult | CatchupPlaneNotAttempted>]>)('reports nothing and asks nothing when %s', async (_label, answers) => {
    const requests = new CatchupDurableRequests();
    for (const answer of answers) requests.record(answer);
    const catalogOwns = vi.fn(async () => true);

    expect(await requests.report(catalogOwns)).toEqual({});
    expect(catalogOwns).not.toHaveBeenCalled();
  });

  it.each([
    ['says no', async () => false],
    ['answers something other than true', async () => 'yes'],
    ['cannot answer', async () => { throw new Error('Unknown catch-up worker invoke method'); }],
  ])('reports nothing when the host %s', async (_label, catalogOwns) => {
    const requests = new CatchupDurableRequests();
    requests.record(refused);

    expect(await requests.report(catalogOwns)).toEqual({});
  });

  it('knows which peers hold a durable answer, so the walk never leaves one still answering', async () => {
    const requests = new CatchupDurableRequests();
    let answer!: (result: DurableSyncResult) => void;
    const pending = requests.ask('peer-slow', () => new Promise<DurableSyncResult>((resolve) => { answer = resolve; }));

    // A request that is open may yet bring the plane an answer.
    expect(requests.holdsNoDurableAnswer('peer-slow')).toBe(false);
    expect(requests.holdsNoDurableAnswer('peer-never-asked')).toBe(true);

    const result = { ...createIncompleteDurableSyncResult(), verifiedPrivateOnlyResponses: 1 };
    answer(result);
    expect(await pending).toEqual(result);
    // One that ran counts for the plane once its round is reduced.
    expect(requests.holdsNoDurableAnswer('peer-slow')).toBe(false);

    // A refusal brings the plane nothing, and is still recorded as one.
    expect(await requests.ask('peer-refused', async () => refused)).toBe(refused);
    expect(requests.holdsNoDurableAnswer('peer-refused')).toBe(true);
    expect(await requests.report(async () => true)).toEqual({});
  });

  it('closes a request whose send failed', async () => {
    const requests = new CatchupDurableRequests();

    await expect(requests.ask('peer-broken', async () => { throw new Error('gone'); })).rejects.toThrow('gone');

    expect(requests.holdsNoDurableAnswer('peer-broken')).toBe(true);
  });
});
