import { afterEach, describe, expect, it, vi } from 'vitest';
import { getMetrics } from '@origintrail-official/dkg-core';
import {
  AGENTS_PHONEBOOK_CURATOR_MISS_SUPPRESSION_MS,
  AGENTS_PHONEBOOK_FETCH_BUDGET_MS,
  AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS,
  AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS,
  AGENTS_PHONEBOOK_MIN_NETWORK_TRIPLES,
  AGENTS_PHONEBOOK_NEW_KEY_SPACING_MS,
  AGENTS_PHONEBOOK_POLICY_VERDICT_TTL_MS,
  OnDemandAgentsPhonebookFetcher,
  onDemandAgentsPhonebookFor,
  peekOnDemandAgentsPhonebook,
  resolveOnDemandAgentsPhonebookFetch,
  type AgentsPhonebookAccessPolicy,
  type AgentsPhonebookCandidatePeer,
  type AgentsPhonebookPeerSyncResult,
  type OnDemandAgentsPhonebookDeps,
  type OnDemandAgentsPhonebookOptions,
} from '../src/sync/on-demand-agents-phonebook.js';
import { W1MetricsHarness } from './_helpers/w1-metrics.js';

const OWNER = '0x64529c023d853371228923B4FdA5FB22F929bf51';
const OTHER_OWNER = '0x00000000000000000000000000000000000000a2';
const CG = `${OWNER}/bb-open-9c3f0`;
const CG_SAME_OWNER = `${OWNER}/bb-open-42260`;
const CG_OTHER_OWNER = `${OTHER_OWNER}/elsewhere`;

const CORE_A = '12D3KooWCoreAAAAAAAA';
const CORE_B = '12D3KooWCoreBBBBBBBB';
const CORE_C = '12D3KooWCoreCCCCCCCC';
const EDGE = '12D3KooWEdgeEEEEEEEE';
const EDGE_2 = '12D3KooWEdgeFFFFFFFF';
const EDGE_3 = '12D3KooWEdgeGGGGGGGG';

type SyncBehaviour = (
  peerId: string,
  options: { signal: AbortSignal; totalTimeoutMs: number },
) => Promise<AgentsPhonebookPeerSyncResult>;

function complete(fetchedTriples: number): AgentsPhonebookPeerSyncResult {
  return { fetchedTriples, insertedTriples: fetchedTriples, complete: true };
}

function createHarness(
  options: OnDemandAgentsPhonebookOptions & {
    peers?: AgentsPhonebookCandidatePeer[];
    subscribed?: string[];
    policies?: Record<string, AgentsPhonebookAccessPolicy>;
    /** Wallets (lower-cased) a successful sync adds to the phonebook. */
    syncAddsWallets?: string[];
    /** Wallets (lower-cased) whose encryption key a successful sync adds; defaults to `syncAddsWallets`. */
    syncAddsKeys?: string[];
    sync?: SyncBehaviour;
  } = {},
) {
  let now = 10_000_000;
  const phonebook = new Set<string>();
  /** Wallets whose usable encryption key the store holds. */
  const recipientKeys = new Set<string>();
  /** The owner's peers that the phonebook lists. */
  const listed = new Set<string>();
  const subscriptions = new Set(options.subscribed ?? [CG]);
  const policies = new Map(Object.entries(options.policies ?? {}));
  const peers: AgentsPhonebookCandidatePeer[] = [...(options.peers ?? [{ peerId: CORE_A, core: true }])];
  const syncCalls: Array<{ peerId: string; totalTimeoutMs: number; signal: AbortSignal }> = [];
  const resolvedBatches: string[][] = [];
  const info: string[] = [];
  const debug: string[] = [];
  let enabled = true;
  const syncAddsWallets = options.syncAddsWallets ?? [OWNER.toLowerCase()];
  const syncAddsKeys = options.syncAddsKeys ?? syncAddsWallets;
  const sync: SyncBehaviour = options.sync ?? (async () => {
    for (const wallet of syncAddsWallets) phonebook.add(wallet);
    for (const wallet of syncAddsKeys) recipientKeys.add(wallet);
    return complete(75_141);
  });
  const deps: OnDemandAgentsPhonebookDeps = {
    isEnabled: vi.fn(() => enabled),
    remoteCuratorWallet: (contextGraphId) => /^(0x[0-9a-fA-F]{40})\/.+$/.exec(contextGraphId)?.[1] ?? null,
    isActiveSubscription: (contextGraphId) => subscriptions.has(contextGraphId),
    phonebookHasWallet: vi.fn(async (wallet: string) => phonebook.has(wallet.toLowerCase())),
    listedPeers: vi.fn(async () => [...listed]),
    recipientKeyKnown: vi.fn(async (wallet: string) => recipientKeys.has(wallet.toLowerCase())),
    readAccessPolicy: vi.fn(async (contextGraphId: string) => policies.get(contextGraphId) ?? 'public'),
    listConnectedPeers: () => peers,
    preparePeer: vi.fn(async () => true),
    syncAgentsFromPeer: vi.fn(async (peerId: string, syncOptions: { signal: AbortSignal; totalTimeoutMs: number }) => {
      syncCalls.push({ peerId, ...syncOptions });
      return sync(peerId, syncOptions);
    }),
    whileFetching: (_findsOwner, fetch) => fetch(),
    onCuratorsResolved: (contextGraphIds) => { resolvedBatches.push([...contextGraphIds]); },
    logInfo: (message) => { info.push(message); },
    logDebug: (message) => { debug.push(message); },
  };
  const fetcher = new OnDemandAgentsPhonebookFetcher(deps, {
    now: () => now,
    noPeerRetryMs: 5,
    ...options,
  });
  return {
    fetcher,
    deps,
    phonebook,
    recipientKeys,
    listed,
    subscriptions,
    policies,
    peers,
    syncCalls,
    resolvedBatches,
    info,
    debug,
    advance(ms: number) { now += ms; },
    setEnabled(value: boolean) { enabled = value; },
  };
}

/**
 * Hold the fetch's post-walk phonebook check: the owner's second lookup (the
 * first is the qualification check). The peer walk is complete by then.
 */
function holdPostWalkOwnerCheck(h: ReturnType<typeof createHarness>) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  let ownerLookups = 0;
  vi.mocked(h.deps.phonebookHasWallet).mockImplementation(async (wallet: string) => {
    if (wallet.toLowerCase() === OWNER.toLowerCase()) {
      ownerLookups += 1;
      if (ownerLookups === 2) {
        held = true;
        await released;
      }
    }
    return h.phonebook.has(wallet.toLowerCase());
  });
  return { release: () => release(), isHeld: () => held };
}

describe('resolveOnDemandAgentsPhonebookFetch', () => {
  it('is on by default on an Edge and off where the phonebook already syncs on connect', () => {
    expect(resolveOnDemandAgentsPhonebookFetch({})).toBe(true);
    expect(resolveOnDemandAgentsPhonebookFetch({ nodeRole: 'edge' })).toBe(true);
    expect(resolveOnDemandAgentsPhonebookFetch({ nodeRole: 'core' })).toBe(false);
    expect(resolveOnDemandAgentsPhonebookFetch({ nodeRole: 'edge', envValue: '1' })).toBe(false);
    expect(resolveOnDemandAgentsPhonebookFetch({ nodeRole: 'edge', configValue: true })).toBe(false);
    // A Core that turned the on-connect sync off falls back to the on-demand fetch.
    expect(resolveOnDemandAgentsPhonebookFetch({ nodeRole: 'core', envValue: '0' })).toBe(true);
  });

  it('lets the environment win over config for the kill switch', () => {
    expect(resolveOnDemandAgentsPhonebookFetch({ onDemandConfigValue: false })).toBe(false);
    expect(resolveOnDemandAgentsPhonebookFetch({ onDemandEnvValue: '0', onDemandConfigValue: true })).toBe(false);
    expect(resolveOnDemandAgentsPhonebookFetch({ onDemandEnvValue: 'off' })).toBe(false);
    expect(resolveOnDemandAgentsPhonebookFetch({ onDemandEnvValue: '1', onDemandConfigValue: false })).toBe(true);
    // An unrecognized value is unset, not truthy.
    expect(resolveOnDemandAgentsPhonebookFetch({ onDemandEnvValue: 'maybe', onDemandConfigValue: false })).toBe(false);
  });
});

describe('OnDemandAgentsPhonebookFetcher', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('coalesces graphs of one owner into exactly one bounded fetch and reports the resolved curator', async () => {
    const h = createHarness({ subscribed: [CG, CG_SAME_OWNER] });

    h.fetcher.request(CG, 'subscribe');
    h.fetcher.request(CG_SAME_OWNER, 'vm-reconcile');
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();

    expect(h.syncCalls.map(({ peerId }) => peerId)).toEqual([CORE_A]);
    expect(h.syncCalls[0]!.totalTimeoutMs).toBeGreaterThan(0);
    expect(h.syncCalls[0]!.totalTimeoutMs).toBeLessThanOrEqual(AGENTS_PHONEBOOK_FETCH_BUDGET_MS);
    expect(h.resolvedBatches).toEqual([[CG, CG_SAME_OWNER]]);
    expect(h.info).toHaveLength(1);
    expect(h.info[0]).toContain('trigger=subscribe');
    expect(h.info[0]).toContain(`graph=${CG} (+1)`);
    expect(h.info[0]).toContain(`peers=[${CORE_A.slice(-8)}:core:complete:75141]`);
    expect(h.info[0]).toContain('fetched=75141 inserted=75141 durationMs=');
    expect(h.info[0]).toContain('curatorResolved=2/2 outcome=complete');
    expect(h.info[0]).toContain(`nextFetchInMs=${AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS}`);
    expect(h.info[0]).toMatch(/durationMs=\d+/);
  });

  it('asks known Cores first, in connection order, and stops after the first complete Core phonebook', async () => {
    const h = createHarness({
      // Connection order differs from peer-id order: CORE_B connected first.
      peers: [
        { peerId: EDGE, core: false },
        { peerId: CORE_B, core: true },
        { peerId: CORE_A, core: true },
      ],
      // The phonebook does not contain the owner: only the complete Core stops the walk.
      syncAddsWallets: [],
    });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    expect(h.syncCalls.map(({ peerId }) => peerId)).toEqual([CORE_B]);
  });

  it('asks a peer again while this node\'s own sync slots turn the request away, and counts no answer until one comes', async () => {
    const deferred = { fetchedTriples: 0, insertedTriples: 0, complete: false, deferred: true };
    let refusals = 2;
    let addOwner = (): void => {};
    const h = createHarness({
      localDeferralRetryMs: 1,
      sync: async () => {
        if (refusals > 0) {
          refusals -= 1;
          return deferred;
        }
        addOwner();
        return complete(75_141);
      },
    });
    addOwner = () => { h.phonebook.add(OWNER.toLowerCase()); };

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    expect(h.syncCalls.map(({ peerId }) => peerId)).toEqual([CORE_A, CORE_A, CORE_A]);
    expect(h.info).toHaveLength(1);
    expect(h.info[0]).toContain(`peers=[${CORE_A.slice(-8)}:core:complete:75141]`);
    expect(h.info[0]).toContain('outcome=complete');
    expect(h.resolvedBatches).toEqual([[CG]]);
  });

  it('starts no cooldown when this node\'s own sync slots stay busy, and asks again on the re-check', async () => {
    const deferred = { fetchedTriples: 0, insertedTriples: 0, complete: false, deferred: true };
    let busy = true;
    let addOwner = (): void => {};
    const h = createHarness({
      localDeferralRetryMs: 1,
      localDeferralMaxRetries: 2,
      sync: async () => {
        if (busy) return deferred;
        addOwner();
        return complete(75_141);
      },
    });
    addOwner = () => { h.phonebook.add(OWNER.toLowerCase()); };

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    // Asked once and again twice; never counted as an answer.
    expect(h.syncCalls).toHaveLength(3);
    expect(h.info).toEqual([]);
    expect(h.debug.some((line) => line.includes("this node's sync slots stayed busy"))).toBe(true);

    busy = false;
    await vi.waitFor(() => expect(h.info).toHaveLength(1));
    await h.fetcher.whenIdle();
    expect(h.info[0]).toContain('outcome=complete');
    expect(h.resolvedBatches).toEqual([[CG]]);
  });

  it('does not take an empty "complete" Core answer for the network phonebook', async () => {
    // A just-started or lean Core answers a full scan as complete with no rows.
    const h = createHarness({
      peers: [
        { peerId: CORE_A, core: true },
        { peerId: CORE_B, core: true },
      ],
      syncAddsWallets: [],
      sync: async () => complete(0),
    });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    // The empty answer neither ends the walk nor counts as a complete fetch...
    expect(h.syncCalls.map(({ peerId }) => peerId)).toEqual([CORE_A, CORE_B]);
    expect(h.info[0]).toContain('outcome=empty');
    expect(h.info[0]).toContain(`nextFetchInMs=${AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS}`);

    // ...and the graph is not suppressed for hours: it asks again after the
    // short cooldown.
    h.advance(AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS);
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(4);
  });

  it('needs a real phonebook, not a lean Core answer, before suppressing a graph', async () => {
    const leanTriples = 60;
    const h = createHarness({
      peers: [
        { peerId: CORE_A, core: true },
        { peerId: CORE_B, core: true },
      ],
      syncAddsWallets: [],
      sync: async (peerId) => complete(
        peerId === CORE_A ? leanTriples : AGENTS_PHONEBOOK_MIN_NETWORK_TRIPLES,
      ),
    });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    // The lean Core does not end the walk; the next Core's phonebook does.
    expect(h.syncCalls.map(({ peerId }) => peerId)).toEqual([CORE_A, CORE_B]);
    expect(h.info[0]).toContain('curatorResolved=0/1 outcome=complete');
    h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(2);

    // Only lean answers: a partial fetch, the ordinary cooldown, no suppression.
    const lean = createHarness({
      syncAddsWallets: [],
      sync: async () => complete(leanTriples),
    });
    lean.fetcher.request(CG, 'subscribe');
    await lean.fetcher.whenIdle();
    expect(lean.info[0]).toContain('outcome=partial');
    lean.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
    lean.fetcher.request(CG, 'vm-reconcile');
    await lean.fetcher.whenIdle();
    expect(lean.syncCalls).toHaveLength(2);
  });

  it('moves to the next peer after a failed one and never exceeds the peer cap', async () => {
    const h = createHarness({
      peers: [
        { peerId: CORE_A, core: true },
        { peerId: CORE_B, core: true },
        { peerId: CORE_C, core: true },
        { peerId: EDGE, core: false },
      ],
      sync: async () => { throw new Error('The stream has been reset'); },
    });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    expect(h.syncCalls.map(({ peerId }) => peerId)).toEqual([CORE_A, CORE_B, CORE_C]);
    expect(h.resolvedBatches).toEqual([]);
    expect(h.info[0]).toContain('outcome=failed');
    expect(h.info[0]).toContain(`nextFetchInMs=${AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS}`);
    expect(h.debug.some((line) => line.includes('The stream has been reset'))).toBe(true);
  });

  it('skips a peer that fails admission or has no sync protocol without spending the peer cap', async () => {
    const h = createHarness({
      peers: [
        { peerId: CORE_A, core: true },
        { peerId: CORE_B, core: true },
      ],
    });
    vi.mocked(h.deps.preparePeer).mockImplementation(async (peerId) => {
      if (peerId === CORE_A) throw new Error('identity probe failed');
      return true;
    });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    expect(h.syncCalls.map(({ peerId }) => peerId)).toEqual([CORE_B]);
  });

  it('keeps walking past partial or non-Core phonebooks without the owner and stops once it resolves', async () => {
    const h = createHarness({
      maxPeers: 5,
      peers: [
        { peerId: EDGE, core: false },
        { peerId: EDGE_2, core: false },
        { peerId: EDGE_3, core: false },
        { peerId: CORE_A, core: true },
      ],
      sync: async (peerId) => {
        // A Core cut short by its budget, then an Edge whose small phonebook is
        // complete but lacks the owner; neither may end the walk.
        if (peerId === CORE_A) return { fetchedTriples: 900, insertedTriples: 900, complete: false };
        if (peerId === EDGE) return complete(40);
        h.phonebook.add(OWNER.toLowerCase());
        return complete(60);
      },
    });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    expect(h.syncCalls.map(({ peerId }) => peerId)).toEqual([CORE_A, EDGE, EDGE_2]);
    expect(h.resolvedBatches).toEqual([[CG]]);
    expect(h.info[0]).toContain(`${CORE_A.slice(-8)}:core:partial:900`);
    expect(h.info[0]).toContain(`${EDGE.slice(-8)}:peer:complete:40`);
    expect(h.info[0]).toContain('outcome=complete');
  });

  it('reports a partial fetch when data arrived but the owner is still unknown, and asks again after the short cooldown', async () => {
    const h = createHarness({
      maxPeers: 1,
      sync: async () => ({ fetchedTriples: 900, insertedTriples: 900, complete: false }),
    });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    expect(h.info[0]).toContain('curatorResolved=0/1 outcome=partial');
    // A partial fetch left what it was asked for unresolved: it is spaced like a failed one.
    expect(h.info[0]).toContain(`nextFetchInMs=${AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS}`);
    expect(h.resolvedBatches).toEqual([]);

    h.advance(AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS - 1);
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);
    h.advance(1);
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(2);
  });

  // Partial answers that repeat come from Cores that stay overloaded: only the
  // first partial fetch in a row is followed by the short cooldown.
  it('spaces a second partial fetch in a row by the full cooldown, and the first partial after another outcome by the short one', async () => {
    const answers: Array<'partial' | 'failed'> = ['partial', 'partial', 'partial', 'failed', 'partial'];
    const h = createHarness({
      maxPeers: 1,
      sync: async () => {
        if (answers.shift() === 'failed') throw new Error('stream reset');
        return { fetchedTriples: 900, insertedTriples: 900, complete: false };
      },
    });
    const spacings: string[] = [];
    for (let fetch = 0; fetch < 5; fetch += 1) {
      h.fetcher.request(CG, 'vm-reconcile');
      await h.fetcher.whenIdle();
      const line = h.info.at(-1) ?? '';
      spacings.push(`${/outcome=(\w+)/.exec(line)?.[1]}:${/nextFetchInMs=(\d+)/.exec(line)?.[1]}`);
      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
    }
    const short = AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS;
    const full = AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS;
    expect(spacings).toEqual([`partial:${short}`, `partial:${full}`, `partial:${full}`, `failed:${short}`, `partial:${short}`]);
    expect(h.syncCalls).toHaveLength(5);
  });

  it('does not repeat inside the cooldown, and fetches again once it expires', async () => {
    const h = createHarness({ subscribed: [CG, CG_OTHER_OWNER] });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);

    // Another graph whose owner is still unknown asks inside the cooldown.
    h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS - 1);
    h.fetcher.request(CG_OTHER_OWNER, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);
    expect(h.deps.phonebookHasWallet).not.toHaveBeenCalledWith(OTHER_OWNER, expect.anything());

    h.advance(1);
    h.fetcher.request(CG_OTHER_OWNER, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(2);
    expect(h.info[1]).toContain('trigger=vm-reconcile');
  });

  it('spaces a failed fetch by the shorter failure cooldown', async () => {
    let fail = true;
    const h = createHarness({
      sync: async () => {
        if (fail) throw new Error('reset');
        h.phonebook.add(OWNER.toLowerCase());
        return complete(10);
      },
    });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);

    fail = false;
    h.advance(AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS - 1);
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);

    h.advance(1);
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(2);
    expect(h.resolvedBatches).toEqual([[CG]]);
  });

  it('does nothing when the kill switch is off', async () => {
    const h = createHarness();
    h.setEnabled(false);

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    expect(h.deps.phonebookHasWallet).not.toHaveBeenCalled();
    expect(h.deps.readAccessPolicy).not.toHaveBeenCalled();
    expect(h.syncCalls).toEqual([]);
  });

  it('never fetches for a graph that is not public on chain', async () => {
    const h = createHarness({ policies: { [CG]: 'not-public' } });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();

    expect(h.syncCalls).toEqual([]);
    // The private verdict is reused instead of read on every reconcile pass.
    expect(h.deps.readAccessPolicy).toHaveBeenCalledTimes(1);

    h.advance(AGENTS_PHONEBOOK_POLICY_VERDICT_TTL_MS);
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.deps.readAccessPolicy).toHaveBeenCalledTimes(2);
    expect(h.syncCalls).toEqual([]);
  });

  it('treats an unanswered policy read as no verdict and reads again next time', async () => {
    const h = createHarness({ policies: { [CG]: 'unknown' } });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toEqual([]);

    h.policies.set(CG, 'public');
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.deps.readAccessPolicy).toHaveBeenCalledTimes(2);
    expect(h.syncCalls).toHaveLength(1);
  });

  it('ignores graphs that cannot use the phonebook or already resolve their owner', async () => {
    const h = createHarness({ subscribed: [CG, 'legacy-global-cg', 'agents', CG_OTHER_OWNER] });
    h.phonebook.add(OTHER_OWNER.toLowerCase());

    h.fetcher.request('legacy-global-cg', 'vm-reconcile');
    h.fetcher.request('agents', 'subscribe');
    h.fetcher.request(CG_OTHER_OWNER, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toEqual([]);
    expect(h.deps.readAccessPolicy).not.toHaveBeenCalled();

    // Not (or no longer) subscribed.
    h.subscriptions.delete(CG);
    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toEqual([]);
  });

  it('waits for a usable peer without starting a cooldown, then fetches once one appears', async () => {
    const h = createHarness({ peers: [] });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toEqual([]);
    expect(h.debug.some((line) => line.includes('no usable connected peer'))).toBe(true);
    expect(h.info).toEqual([]);

    h.peers.push({ peerId: CORE_A, core: true });
    await vi.waitFor(() => expect(h.syncCalls).toHaveLength(1));
    await h.fetcher.whenIdle();
    expect(h.info[0]).toContain('trigger=subscribe');
    expect(h.resolvedBatches).toEqual([[CG]]);
  });

  it('starts at once when another graph asks while a re-check is pending, and cancels that re-check', async () => {
    const h = createHarness({ peers: [], noPeerRetryMs: 60_000, subscribed: [CG, CG_SAME_OWNER] });

    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toEqual([]);

    h.peers.push({ peerId: CORE_A, core: true });
    h.fetcher.request(CG_SAME_OWNER, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);
    expect(h.resolvedBatches).toEqual([[CG, CG_SAME_OWNER]]);
    // The first trigger labels the fetch.
    expect(h.info[0]).toContain('trigger=vm-reconcile');
  });

  it('gives every wait for a peer its own bounded re-check budget', async () => {
    const noPeerLines = (h: ReturnType<typeof createHarness>) => (
      h.debug.filter((line) => line.includes('no usable connected peer')).length
    );
    const h = createHarness({ peers: [], noPeerMaxRetries: 2, subscribed: [CG, CG_OTHER_OWNER] });

    // First wait: one probe plus two re-checks, then the budget is spent and
    // the wanted graph is dropped.
    h.fetcher.request(CG, 'subscribe');
    await vi.waitFor(() => expect(noPeerLines(h)).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await h.fetcher.whenIdle();
    expect(noPeerLines(h)).toBe(3);

    // A later wait, still with no peer and for another graph, re-checks again
    // with a full budget instead of a single probe.
    h.fetcher.request(CG_OTHER_OWNER, 'vm-reconcile');
    await vi.waitFor(() => expect(noPeerLines(h)).toBe(6));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await h.fetcher.whenIdle();
    expect(noPeerLines(h)).toBe(6);
    expect(h.syncCalls).toEqual([]);
  });

  it('bounds the no-peer re-check and lets a later trigger ask again', async () => {
    const h = createHarness({ peers: [], noPeerMaxRetries: 2 });

    h.fetcher.request(CG, 'subscribe');
    await vi.waitFor(() => {
      expect(h.debug.filter((line) => line.includes('no usable connected peer'))).toHaveLength(3);
    });
    // Give a fourth re-check the chance to fire: it must not.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await h.fetcher.whenIdle();
    expect(h.debug.filter((line) => line.includes('no usable connected peer'))).toHaveLength(3);

    h.peers.push({ peerId: CORE_A, core: true });
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);
  });

  it('stops asking for hours for a graph whose owner a complete Core phonebook lacks', async () => {
    const h = createHarness({ subscribed: [CG, CG_OTHER_OWNER], syncAddsWallets: [] });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);
    expect(h.info[0]).toContain('curatorResolved=0/1 outcome=complete');
    expect(h.resolvedBatches).toEqual([]);

    // After the ordinary cooldown the missing graph stays quiet...
    h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);
    // ...while another graph may still fetch.
    h.fetcher.request(CG_OTHER_OWNER, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(2);

    h.advance(AGENTS_PHONEBOOK_CURATOR_MISS_SUPPRESSION_MS);
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(3);
  });

  it('shares one wall-clock budget across peers and aborts a peer that outlives it', async () => {
    const h = createHarness({
      budgetMs: 25,
      peers: [
        { peerId: CORE_A, core: true },
        { peerId: CORE_B, core: true },
      ],
      sync: (_peerId, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    });

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    expect(h.syncCalls.map(({ peerId }) => peerId)).toEqual([CORE_A]);
    expect(h.syncCalls[0]!.signal.aborted).toBe(true);
    expect(h.syncCalls[0]!.totalTimeoutMs).toBeLessThanOrEqual(25);
    expect(h.info[0]).toContain('outcome=failed');
  });

  it('drops a graph that qualifies after the fetch read its list instead of parking it', async () => {
    const h = createHarness({ subscribed: [CG, CG_OTHER_OWNER] });
    const postWalk = holdPostWalkOwnerCheck(h);

    h.fetcher.request(CG, 'subscribe');
    await vi.waitFor(() => expect(postWalk.isHeld()).toBe(true));
    // Qualifies while the finished fetch is still reporting.
    h.fetcher.request(CG_OTHER_OWNER, 'vm-reconcile');
    await vi.waitFor(() => expect(h.deps.readAccessPolicy).toHaveBeenCalledWith(
      CG_OTHER_OWNER,
      expect.anything(),
    ));
    postWalk.release();
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);

    h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
    h.fetcher.request(CG_OTHER_OWNER, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(2);
  });

  it('reports nothing and schedules no recovery when closed after the peer walk', async () => {
    const add = vi.spyOn(getMetrics().agentsPhonebookFetchTotal, 'add');
    const h = createHarness();
    const postWalk = holdPostWalkOwnerCheck(h);

    h.fetcher.request(CG, 'subscribe');
    await vi.waitFor(() => expect(postWalk.isHeld()).toBe(true));
    // stop() closes the fetcher while the finished walk is still reporting.
    const closing = h.fetcher.close();
    postWalk.release();
    await closing;

    expect(h.syncCalls).toHaveLength(1);
    expect(h.info).toEqual([]);
    expect(h.resolvedBatches).toEqual([]);
    expect(add.mock.calls.filter(([, attributes]) => (
      attributes !== undefined && 'curator_resolved' in attributes
    ))).toEqual([]);
  });

  it('close aborts an in-flight fetch without reporting it, and reopen admits requests again', async () => {
    const h = createHarness({
      sync: (_peerId, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    });

    h.fetcher.request(CG, 'subscribe');
    await vi.waitFor(() => expect(h.syncCalls).toHaveLength(1));
    await h.fetcher.close();
    expect(h.syncCalls[0]!.signal.aborted).toBe(true);
    expect(h.info).toEqual([]);

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);

    h.fetcher.reopen();
    vi.mocked(h.deps.syncAgentsFromPeer).mockImplementation(async (peerId, syncOptions) => {
      h.syncCalls.push({ peerId, ...syncOptions });
      h.phonebook.add(OWNER.toLowerCase());
      return complete(5);
    });
    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(2);
    expect(h.resolvedBatches).toEqual([[CG]]);
  });

  it('never throws into its caller, even when a dependency does', async () => {
    const h = createHarness();
    vi.mocked(h.deps.isEnabled).mockImplementation(() => { throw new Error('config unreadable'); });
    expect(() => h.fetcher.request(CG, 'subscribe')).not.toThrow();

    vi.mocked(h.deps.isEnabled).mockReturnValue(true);
    vi.mocked(h.deps.phonebookHasWallet).mockRejectedValue(new Error('store busy'));
    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toEqual([]);
    expect(h.debug.some((line) => line.includes('store busy'))).toBe(true);
  });

  it('counts fetches by trigger, outcome and whether a wanted curator resolved', async () => {
    const add = vi.spyOn(getMetrics().agentsPhonebookFetchTotal, 'add');
    const record = vi.spyOn(getMetrics().agentsPhonebookFetchDurationMs, 'record');
    const h = createHarness();

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    // Without a meter provider every instrument is one shared no-op, so keep
    // only the calls carrying this module's labels.
    const fetchCounts = add.mock.calls.filter(([, attributes]) => (
      attributes !== undefined && 'curator_resolved' in attributes
    ));
    expect(fetchCounts).toEqual([
      [1, { trigger: 'subscribe', outcome: 'complete', curator_resolved: 'true' }],
    ]);
    const durations = record.mock.calls.filter(([, attributes]) => (
      attributes?.['trigger'] === 'subscribe' && attributes?.['outcome'] === 'complete'
    ));
    expect(durations).toHaveLength(1);
  });

  it('drops a graph whose checks finish inside the cooldown, so it can ask again later', async () => {
    let releasePolicy!: () => void;
    let blockOnce = true;
    const h = createHarness({ subscribed: [CG, CG_OTHER_OWNER] });
    vi.mocked(h.deps.readAccessPolicy).mockImplementation(async (contextGraphId) => {
      if (contextGraphId === CG_OTHER_OWNER && blockOnce) {
        blockOnce = false;
        await new Promise<void>((resolve) => { releasePolicy = resolve; });
      }
      return 'public';
    });

    h.fetcher.request(CG_OTHER_OWNER, 'vm-reconcile');
    await vi.waitFor(() => expect(releasePolicy).toBeTypeOf('function'));
    h.fetcher.request(CG, 'subscribe');
    await vi.waitFor(() => expect(h.info).toHaveLength(1));
    // The fetch for CG is done and cooling down when this check completes.
    releasePolicy();
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(1);

    h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
    h.fetcher.request(CG_OTHER_OWNER, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.syncCalls).toHaveLength(2);
  });

  it('recovers from an unexpected fetch error through the bounded re-check', async () => {
    const h = createHarness();
    const listConnectedPeers = h.deps.listConnectedPeers;
    let calls = 0;
    h.deps.listConnectedPeers = () => {
      calls += 1;
      if (calls === 1) throw new Error('connection manager closed');
      return listConnectedPeers();
    };

    h.fetcher.request(CG, 'subscribe');
    await vi.waitFor(() => expect(h.syncCalls).toHaveLength(1));
    await h.fetcher.whenIdle();
    expect(h.debug.some((line) => line.includes('fetch stopped: connection manager closed'))).toBe(true);
    expect(h.resolvedBatches).toEqual([[CG]]);
  });

  it('keeps fetching when the metrics exporter throws', async () => {
    vi.spyOn(getMetrics().agentsPhonebookFetchTotal, 'add').mockImplementation(() => {
      throw new Error('exporter down');
    });
    const h = createHarness();

    h.fetcher.request(CG, 'subscribe');
    await h.fetcher.whenIdle();

    expect(h.info[0]).toContain('outcome=complete');
    expect(h.resolvedBatches).toEqual([[CG]]);
  });

  it('bounds its per-graph state', async () => {
    const graphs = [CG, CG_SAME_OWNER, CG_OTHER_OWNER];
    const h = createHarness({
      subscribed: graphs,
      maxStateEntries: 2,
      policies: Object.fromEntries(graphs.map((graph) => [graph, 'not-public'])),
    });

    for (const graph of graphs) {
      h.fetcher.request(graph, 'vm-reconcile');
      await h.fetcher.whenIdle();
    }
    expect(h.deps.readAccessPolicy).toHaveBeenCalledTimes(3);
    // The oldest verdict was evicted and is read again; the newest is reused.
    h.fetcher.request(CG, 'vm-reconcile');
    await h.fetcher.whenIdle();
    h.fetcher.request(CG_OTHER_OWNER, 'vm-reconcile');
    await h.fetcher.whenIdle();
    expect(h.deps.readAccessPolicy).toHaveBeenCalledTimes(4);
    expect(h.syncCalls).toEqual([]);
  });

  it('keeps one fetcher per host', () => {
    const host = {};
    expect(peekOnDemandAgentsPhonebook(host)).toBeUndefined();
    const create = vi.fn(() => createHarness().fetcher);
    const first = onDemandAgentsPhonebookFor(host, create);
    expect(onDemandAgentsPhonebookFor(host, create)).toBe(first);
    expect(peekOnDemandAgentsPhonebook(host)).toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('on-demand agents phonebook fetch duration buckets', () => {
  const harness = new W1MetricsHarness();

  afterEach(async () => {
    await harness.dispose();
  });

  it('resolves every fetch duration, up to one that ran into its budget, in a finite bucket', async () => {
    harness.install();
    // Observed full fetches (24.1 s on 2026-09-23, 34.6 s on 2026-09-24), and
    // one that ran into its budget: its abort lands a little after the budget.
    const DURATIONS_MS = [24_120, 34_577, AGENTS_PHONEBOOK_FETCH_BUDGET_MS + 1_000];
    for (const durationMs of DURATIONS_MS) {
      let h!: ReturnType<typeof createHarness>;
      h = createHarness({
        sync: async () => {
          h.advance(durationMs);
          h.phonebook.add(OWNER.toLowerCase());
          return complete(75_141);
        },
      });
      h.fetcher.request(CG, 'subscribe');
      await vi.waitFor(() => expect(h.info).toHaveLength(1));
      await h.fetcher.whenIdle();
    }

    const points = await harness.buckets('dkg.sync.agents_phonebook.fetch_duration_ms');
    expect(points).toHaveLength(1);
    const { boundaries, counts } = points[0]!;
    // Precondition: every sample was recorded, so an empty histogram cannot
    // satisfy the overflow check below.
    expect(counts.reduce((sum, n) => sum + n, 0)).toBe(DURATIONS_MS.length);
    // Checked against the top finite boundary, never a bucket index, so a
    // retuned list still passes as long as it reaches past the budget.
    expect(boundaries[boundaries.length - 1]!).toBeGreaterThanOrEqual(Math.max(...DURATIONS_MS));
    // The trailing entry is the +Inf overflow: nothing may land there.
    expect(counts[counts.length - 1]!).toBe(0);
  });
});

describe('OnDemandAgentsPhonebookFetcher.ensureWallets for a peer to route to', () => {
  it('fetches for a wallet whose key is known but that has no current peer', async () => {
    const h = createHarness({ syncAddsWallets: [] });
    h.recipientKeys.add(OWNER.toLowerCase());
    expect([...(await h.fetcher.ensureWallets([OWNER]))], 'a key is all a private share asks for').toEqual([OWNER.toLowerCase()]);
    expect(h.syncCalls).toHaveLength(0);

    h.phonebook.delete(OWNER.toLowerCase());
    h.syncCalls.length = 0;
    const known = await h.fetcher.ensureWallets([OWNER], undefined, 'peer');
    expect([...known]).toEqual([]);
    expect(h.syncCalls).toHaveLength(1);
  });

  it('fetches nothing for a wallet with a current peer', async () => {
    const h = createHarness();
    h.phonebook.add(OWNER.toLowerCase());
    expect([...(await h.fetcher.ensureWallets([OWNER], undefined, 'peer'))]).toEqual([OWNER.toLowerCase()]);
    expect(h.syncCalls).toHaveLength(0);
  });

  describe('although it has one', () => {
    const FIRST = '12D3KooWOwnerNodeOne';
    const SECOND = '12D3KooWOwnerNodeTwo';
    const cores = [CORE_A, CORE_B, CORE_C].map((peerId) => ({ peerId, core: true }));
    const partial = { fetchedTriples: 40, insertedTriples: 40, complete: false };
    /** The owner's first node is known, and each Core gives its answer. */
    const known = (sync: (peerId: string, listed: Set<string>) => AgentsPhonebookPeerSyncResult, peers = cores) => {
      const h: ReturnType<typeof createHarness> = createHarness({ peers, sync: async (peerId) => sync(peerId, h.listed) });
      h.phonebook.add(OWNER.toLowerCase());
      h.listed.add(FIRST);
      return { ...h, ask: (evenIfKnown = true) => h.fetcher.ensureWallets([OWNER], undefined, 'peer', evenIfKnown) };
    };
    const asked = (h: Pick<ReturnType<typeof createHarness>, 'syncCalls'>) => h.syncCalls.map(({ peerId }) => peerId);

    it.each([['an empty', complete(0)], ['a partial', partial]])('goes on after %s answer until another peer is listed', async (_case, first) => {
      const h = known((peerId, listed) => {
        if (peerId === CORE_A) return first;
        listed.add(SECOND);
        return partial;
      });
      expect([...(await h.ask())]).toEqual([OWNER.toLowerCase()]);
      expect(asked(h)).toEqual([CORE_A, CORE_B]);
      // Neither the next one nor a usual lookup asks anybody.
      await h.ask();
      await h.ask(false);
      expect(h.syncCalls).toHaveLength(2);
    });

    it('stops at the usual number of peers, and after a complete phonebook', async () => {
      const none = known(() => partial, [...cores, { peerId: EDGE, core: false }]);
      await none.ask();
      expect(asked(none)).toEqual([CORE_A, CORE_B, CORE_C]);
      const whole = known(() => complete(75_141));
      await whole.ask();
      expect(asked(whole)).toEqual([CORE_A]);
      // The peer it has still counts: a usual lookup is not kept from asking later.
      whole.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS + 1);
      whole.phonebook.clear();
      await whole.ask(false);
      expect(whole.syncCalls).toHaveLength(2);
    });

    it('does not make the next fetch go on', async () => {
      const h = known(() => partial);
      await h.ask();
      h.syncCalls.length = 0;
      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS + 1);
      h.phonebook.clear();
      vi.mocked(h.deps.syncAgentsFromPeer).mockImplementation(async (peerId, options) => {
        h.syncCalls.push({ peerId, ...options });
        h.phonebook.add(OWNER.toLowerCase());
        return partial;
      });
      await h.ask(false);
      expect(asked(h)).toEqual([CORE_A]);
    });
  });

  it('resolves the wallet when the fetch brings a current peer', async () => {
    const h = createHarness({ syncAddsWallets: [OWNER.toLowerCase()] });
    expect([...(await h.fetcher.ensureWallets([OWNER], undefined, 'peer'))]).toEqual([OWNER.toLowerCase()]);
    expect(h.syncCalls).toHaveLength(1);
  });

  it('counts a store that cannot answer as no current peer', async () => {
    const h = createHarness({ syncAddsWallets: [] });
    vi.mocked(h.deps.phonebookHasWallet).mockRejectedValue(new Error('store busy'));
    expect([...(await h.fetcher.ensureWallets([OWNER], undefined, 'peer'))]).toEqual([]);
  });

  it('stops asking for hours after a complete Core phonebook gave no current peer, as it does for a graph', async () => {
    const h = createHarness({ syncAddsWallets: [] });
    await h.fetcher.ensureWallets([OWNER], undefined, 'peer');
    expect(h.syncCalls).toHaveLength(1);

    h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS + 1);
    await h.fetcher.ensureWallets([OWNER], undefined, 'peer');
    expect(h.syncCalls, 'the same phonebook has no newer profile; live gossip delivers one').toHaveLength(1);

    h.advance(AGENTS_PHONEBOOK_CURATOR_MISS_SUPPRESSION_MS);
    await h.fetcher.ensureWallets([OWNER], undefined, 'peer');
    expect(h.syncCalls).toHaveLength(2);
  });

  it('does not stop a share that needs a key from asking', async () => {
    const h = createHarness({ syncAddsWallets: [], syncAddsKeys: [] });
    await h.fetcher.ensureWallets([OWNER], undefined, 'peer');
    h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS + 1);
    await h.fetcher.ensureWallets([OWNER]);
    expect(h.syncCalls).toHaveLength(2);
  });

  it('does not suppress peer discovery because only the other outstanding key need is missing', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const wallet = OWNER.toLowerCase();
    const h = createHarness({ sync: async () => {
      await held;
      h.phonebook.add(wallet);
      return complete(75_141);
    } });
    const requests = [h.fetcher.ensureWallets([OWNER], undefined, 'peer')];
    try {
      await vi.waitFor(() => expect(h.syncCalls).toHaveLength(1));
      requests.push(h.fetcher.ensureWallets([wallet], undefined, 'key'));
      await new Promise<void>(resolve => setImmediate(resolve));
      release();
      expect((await Promise.all(requests)).map(known => [...known])).toEqual([[wallet], []]);
      expect(h.info.at(-1)).toContain('recipientsResolved=0/1');
      h.phonebook.delete(wallet);
      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS + 1);
      expect([...(await h.fetcher.ensureWallets([OWNER], undefined, 'peer'))]).toEqual([wallet]);
      expect(h.syncCalls).toHaveLength(2);
    } finally { release(); await Promise.allSettled(requests); await h.fetcher.close(); }
  });

  it('keeps asking when no complete Core phonebook answered: the Core may have been overloaded', async () => {
    const h = createHarness({ syncAddsWallets: [], sync: async () => ({ fetchedTriples: 10, insertedTriples: 10, complete: false }) });
    await h.fetcher.ensureWallets([OWNER], undefined, 'peer');
    expect(h.syncCalls).toHaveLength(1);
    h.advance(AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS + 1);
    await h.fetcher.ensureWallets([OWNER], undefined, 'peer');
    expect(h.syncCalls).toHaveLength(2);
  });
});

describe('OnDemandAgentsPhonebookFetcher.ensureWallets (#2849)', () => {
  it.each(['key', 'peer'] as const)('keeps an earlier %s need when the same wallet asks for the other fact mid-fetch', async firstNeed => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const wallet = OWNER.toLowerCase();
    const secondNeed = firstNeed === 'key' ? 'peer' : 'key';
    const h = createHarness({
      peers: [{ peerId: EDGE, core: false }, { peerId: EDGE_2, core: false }, { peerId: EDGE_3, core: false }],
      sync: async peer => {
        if (peer === EDGE) {
          await held;
          (secondNeed === 'peer' ? h.phonebook : h.recipientKeys).add(wallet);
        } else {
          (firstNeed === 'peer' ? h.phonebook : h.recipientKeys).add(wallet);
        }
        return complete(40);
      },
    });
    const requests = [h.fetcher.ensureWallets([OWNER], undefined, firstNeed)];
    try {
      await vi.waitFor(() => expect(h.syncCalls).toHaveLength(1));
      requests.push(h.fetcher.ensureWallets([wallet], undefined, secondNeed));
      await new Promise<void>(resolve => setImmediate(resolve));
      release();
      expect((await Promise.all(requests)).map(known => [...known])).toEqual([[wallet], [wallet]]);
      expect(h.syncCalls.map(call => call.peerId)).toEqual([EDGE, EDGE_2]);
      expect(h.info.at(-1)).toContain('recipientsResolved=1/1');
    } finally { release(); await Promise.allSettled(requests); await h.fetcher.close(); }
  });

  const MEMBER = '0x00000000000000000000000000000000000000B1';
  const MEMBER_2 = '0x00000000000000000000000000000000000000B2';
  const member = MEMBER.toLowerCase();
  const member2 = MEMBER_2.toLowerCase();

  it('fetches the phonebook for a share recipient whose key is missing and reports it known', async () => {
    const h = createHarness({ syncAddsWallets: [member] });

    const known = await h.fetcher.ensureWallets([MEMBER]);

    expect([...known]).toEqual([member]);
    expect(h.syncCalls).toHaveLength(1);
    expect(h.info.at(-1)).toContain('trigger=share-recipient');
    expect(h.info.at(-1)).toContain('recipientsResolved=1/1');
    // A share recipient is not a graph owner: no graph recovery is scheduled.
    expect(h.resolvedBatches).toEqual([]);
  });

  it('does not fetch for a recipient whose key the store already holds', async () => {
    const h = createHarness();
    h.recipientKeys.add(member);

    const known = await h.fetcher.ensureWallets([MEMBER]);

    expect([...known]).toEqual([member]);
    expect(h.syncCalls).toHaveLength(0);
  });

  it('fetches for a recipient whose stored profile has no key, and fails closed if none arrives', async () => {
    // An older profile maps the wallet to a peer but carries no key; a Core
    // holds the republished profile with the key.
    const refreshed = createHarness({ syncAddsWallets: [member] });
    refreshed.phonebook.add(member);
    expect([...(await refreshed.fetcher.ensureWallets([MEMBER]))]).toEqual([member]);
    expect(refreshed.syncCalls).toHaveLength(1);
    expect(refreshed.info.at(-1)).toContain('recipientsResolved=1/1');

    // The network has no key either: the fetch runs and reports the wallet unknown.
    const keyless = createHarness({ syncAddsWallets: [member], syncAddsKeys: [] });
    keyless.phonebook.add(member);
    expect([...(await keyless.fetcher.ensureWallets([MEMBER]))]).toEqual([]);
    expect(keyless.syncCalls).toHaveLength(1);
    expect(keyless.info.at(-1)).toContain('recipientsResolved=0/1');
  });

  it('fetches nothing while cooling down, disabled or closed', async () => {
    const h = createHarness({ syncAddsWallets: [member] });
    await h.fetcher.ensureWallets([MEMBER]);
    expect(h.syncCalls).toHaveLength(1);

    // Cooling down: a second missing recipient waits for the next window.
    expect([...(await h.fetcher.ensureWallets([MEMBER_2]))]).toEqual([]);
    expect(h.syncCalls).toHaveLength(1);

    h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS + 1);
    h.setEnabled(false);
    expect([...(await h.fetcher.ensureWallets([MEMBER_2]))]).toEqual([]);
    h.setEnabled(true);
    await h.fetcher.close();
    expect([...(await h.fetcher.ensureWallets([MEMBER_2]))]).toEqual([]);
    expect(h.syncCalls).toHaveLength(1);
  });

  it('serves a share that asks mid-fetch from the same fetch, walking on until its recipient resolves', async () => {
    let releaseFirstPeer!: () => void;
    const firstPeerHeld = new Promise<void>((resolve) => { releaseFirstPeer = resolve; });
    const h = createHarness({
      peers: [
        { peerId: EDGE, core: false },
        { peerId: EDGE_2, core: false },
        { peerId: EDGE_3, core: false },
      ],
      // Partial peers: each holds one member's profile.
      sync: async (peerId) => {
        if (peerId === EDGE) {
          await firstPeerHeld;
          h.recipientKeys.add(member);
        }
        if (peerId === EDGE_2) h.recipientKeys.add(member2);
        return complete(40);
      },
    });

    const first = h.fetcher.ensureWallets([MEMBER]);
    await vi.waitFor(() => expect(h.syncCalls).toHaveLength(1));
    // The second share asks while the first peer is still answering.
    const second = h.fetcher.ensureWallets([MEMBER_2]);
    await vi.waitFor(() => expect(h.deps.recipientKeyKnown).toHaveBeenCalledWith(member2, expect.anything()));
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseFirstPeer();

    expect([...(await first)]).toEqual([member]);
    expect([...(await second)]).toEqual([member2]);
    expect(h.syncCalls.map((call) => call.peerId)).toEqual([EDGE, EDGE_2]);
  });

  it('walks peers until every recipient of one request resolves', async () => {
    const h = createHarness({
      peers: [
        { peerId: EDGE, core: false },
        { peerId: EDGE_2, core: false },
        { peerId: EDGE_3, core: false },
      ],
      sync: async (peerId) => {
        if (peerId === EDGE) h.recipientKeys.add(member);
        if (peerId === EDGE_2) h.recipientKeys.add(member2);
        return complete(40);
      },
    });

    const known = await h.fetcher.ensureWallets([MEMBER, MEMBER_2]);

    expect([...known].sort()).toEqual([member, member2].sort());
    expect(h.syncCalls.map((call) => call.peerId)).toEqual([EDGE, EDGE_2]);
    expect(h.info.at(-1)).toContain('recipientsResolved=2/2');
  });

  it('keeps walking peers until the wanted recipient resolves, then stops', async () => {
    const h = createHarness({
      peers: [
        { peerId: EDGE, core: false },
        { peerId: EDGE_2, core: false },
        { peerId: EDGE_3, core: false },
      ],
      sync: async (peerId) => {
        if (peerId === EDGE_2) h.recipientKeys.add(member);
        return complete(40);
      },
    });

    const known = await h.fetcher.ensureWallets([MEMBER]);

    expect([...known]).toEqual([member]);
    expect(h.syncCalls.map((call) => call.peerId)).toEqual([EDGE, EDGE_2]);
  });

  it('stops waiting at the caller signal without aborting the shared fetch', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const h = createHarness({
      sync: async () => {
        await released;
        h.recipientKeys.add(member);
        return complete(75_141);
      },
    });
    const wait = new AbortController();

    const early = h.fetcher.ensureWallets([MEMBER], wait.signal);
    await vi.waitFor(() => expect(h.syncCalls).toHaveLength(1));
    wait.abort();
    expect([...(await early)]).toEqual([]);

    // The fetch still completes and serves the next attempt from the phonebook.
    release();
    await h.fetcher.whenIdle();
    expect([...(await h.fetcher.ensureWallets([MEMBER]))]).toEqual([member]);
    expect(h.syncCalls).toHaveLength(1);
  });

  // The owner of a graph a relay-only member shares into is looked up this way
  // when the share is made. Overloaded Cores answer the first fetch only in
  // part; the owner's lookup must not then wait half an hour for the next one.
  it('fetches again for a wallet a partial fetch left unknown once the short cooldown has passed, not before', async () => {
    let answersInFull = false;
    const h = createHarness({
      maxPeers: 1,
      sync: async () => {
        if (!answersInFull) return { fetchedTriples: 900, insertedTriples: 900, complete: false };
        h.recipientKeys.add(member);
        return complete(75_141);
      },
    });

    expect([...(await h.fetcher.ensureWallets([MEMBER]))]).toEqual([]);
    expect(h.info.at(-1)).toContain('outcome=partial');
    expect(h.info.at(-1)).toContain(`nextFetchInMs=${AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS}`);
    answersInFull = true;

    h.advance(AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS - 1);
    expect([...(await h.fetcher.ensureWallets([MEMBER]))]).toEqual([]);
    expect(h.syncCalls).toHaveLength(1);

    h.advance(1);
    expect([...(await h.fetcher.ensureWallets([MEMBER]))]).toEqual([member]);
    expect(h.syncCalls).toHaveLength(2);
  });

  it('still spaces the next fetch by the full cooldown after a complete one', async () => {
    // The fetch looks for both keys and finds one of them.
    const h = createHarness({ syncAddsWallets: [member] });
    expect([...(await h.fetcher.ensureWallets([MEMBER, MEMBER_2]))]).toEqual([member]);
    expect(h.info.at(-1)).toContain('outcome=complete');
    expect(h.info.at(-1)).toContain(`nextFetchInMs=${AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS}`);

    h.advance(AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS);
    expect([...(await h.fetcher.ensureWallets([MEMBER_2]))]).toEqual([]);
    expect(h.syncCalls).toHaveLength(1);
    h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS - AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS);
    await h.fetcher.ensureWallets([MEMBER_2]);
    expect(h.syncCalls).toHaveLength(2);
  });

  describe('for members whose keys not every Core has', () => {
    const MEMBER_3 = '0x00000000000000000000000000000000000000B3';
    const MEMBER_4 = '0x00000000000000000000000000000000000000B4';
    const CORES = [CORE_A, CORE_B, CORE_C, '12D3KooWCoreDDDDDDDD'].map((peerId) => ({ peerId, core: true }));
    /** Every Core answers with a complete phonebook; `keys` tells whose keys each of them has. */
    const withCores = (keys: Record<string, readonly string[]>) => {
      const h = createHarness({
        peers: CORES,
        sync: async (peerId) => {
          for (const wallet of keys[peerId] ?? []) h.recipientKeys.add(wallet.toLowerCase());
          return complete(75_141);
        },
      });
      return h;
    };
    const asked = (h: ReturnType<typeof withCores>) => h.syncCalls.map((call) => call.peerId);

    it('asks the next Core while the complete phonebook of the first one lacks one of two keys', async () => {
      const h = withCores({ [CORE_A]: [MEMBER], [CORE_B]: [MEMBER, MEMBER_2] });
      expect([...(await h.fetcher.ensureWallets([MEMBER, MEMBER_2]))]).toEqual([member, member2]);
      expect(asked(h)).toEqual([CORE_A, CORE_B]);
    });

    it('asks three Cores within one budget for a key that none has, and nobody again within the cooldown', async () => {
      const h = withCores({ [CORE_A]: [MEMBER] });
      expect([...(await h.fetcher.ensureWallets([MEMBER, MEMBER_2]))]).toEqual([member]);
      expect(asked(h)).toEqual([CORE_A, CORE_B, CORE_C]);
      expect(new Set(h.syncCalls.map((call) => call.signal)).size).toBe(1);
      expect(h.fetcher.keySearchUnfinished([MEMBER_2])).toBe(false);

      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS - 1);
      await h.fetcher.ensureWallets([MEMBER_2]);
      expect(h.syncCalls).toHaveLength(3);
    });

    it('fetches once more after a minute for a key which the last fetch did not look for', async () => {
      const h = withCores({ [CORE_A]: [MEMBER] });
      await h.fetcher.ensureWallets([MEMBER]);
      expect(asked(h)).toEqual([CORE_A]);
      h.recipientKeys.clear();

      h.advance(AGENTS_PHONEBOOK_NEW_KEY_SPACING_MS - 1);
      expect([...(await h.fetcher.ensureWallets([MEMBER_2]))]).toEqual([]);
      expect(h.syncCalls).toHaveLength(1);
      expect(h.fetcher.keySearchUnfinished([MEMBER_2])).toBe(true);

      h.advance(1);
      expect([...(await h.fetcher.ensureWallets([MEMBER]))], 'the last fetch looked for this one').toEqual([]);
      expect(h.syncCalls).toHaveLength(1);
      expect([...(await h.fetcher.ensureWallets([MEMBER_2]))]).toEqual([]);
      expect(asked(h)).toEqual([CORE_A, CORE_A, CORE_B, CORE_C]);
      expect(h.fetcher.keySearchUnfinished([MEMBER_2])).toBe(false);
    });

    it('asks one Core in each later look for a key that stays missing, the one asked longest ago', async () => {
      const h = withCores({});
      const D = CORES[3]!.peerId;
      const look = async (wallet: string) => {
        const before = h.syncCalls.length;
        await h.fetcher.ensureWallets([wallet]);
        return asked(h).slice(before);
      };
      expect(await look(MEMBER)).toEqual([CORE_A, CORE_B, CORE_C]);
      for (const next of [D, CORE_A, CORE_B, CORE_C, D]) {
        h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
        expect(await look(MEMBER)).toEqual([next]);
      }
    });

    it.each([['one such member', [MEMBER], 2], ['two such members in turn', [MEMBER, MEMBER_2], 4]])(
      'keeps the hourly number of downloads low for keys that exist nowhere: %s', async (_name, members, most) => {
        const h = withCores({});
        const perHour: number[] = [];
        for (let hour = 0; hour < 4; hour += 1) {
          const before = h.syncCalls.length;
          // A share every minute.
          for (let minute = 0; minute < 60; minute += 1, h.advance(60_000)) {
            await h.fetcher.ensureWallets([members[minute % members.length]!]);
          }
          perHour.push(h.syncCalls.length - before);
        }
        // The first hour has the first look for each of them, at three Cores.
        expect(perHour[0]).toBeLessThanOrEqual(most + 2 * members.length);
        for (const downloads of perHour.slice(1)) expect(downloads).toBeLessThanOrEqual(most);
      });

    it('goes on to other Cores in the next look when those whose turn it was gave no complete phonebook', async () => {
      const [good, slow] = [['Core1', 'Core2', 'Core3'], ['Core4', 'Core5', 'Core6']];
      const h = createHarness({
        peers: [...good, ...slow].map((peerId) => ({ peerId, core: true })),
        sync: async (peerId) => ({ ...complete(75_141), complete: good.includes(peerId) }),
      });
      await h.fetcher.ensureWallets([MEMBER]);
      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
      await h.fetcher.ensureWallets([MEMBER]);
      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
      await h.fetcher.ensureWallets([MEMBER]);
      expect(h.syncCalls.map((call) => call.peerId)).toEqual([...good, ...slow, 'Core1']);
    });

    it('keeps the turn of a Core that was not asked because the sync slots of this node were busy', async () => {
      let busy = false;
      const h = createHarness({
        peers: CORES, localDeferralRetryMs: 1, localDeferralMaxRetries: 0, noPeerMaxRetries: 0,
        sync: async () => (busy ? { fetchedTriples: 0, insertedTriples: 0, complete: false, deferred: true } : complete(75_141)),
      });
      const D = CORES[3]!.peerId;
      await h.fetcher.ensureWallets([MEMBER]);
      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
      busy = true;
      await h.fetcher.ensureWallets([MEMBER]);
      busy = false;
      await h.fetcher.ensureWallets([MEMBER]);
      expect(h.syncCalls.map((call) => call.peerId)).toEqual([CORE_A, CORE_B, CORE_C, D, D]);
    });

    it('gives a new key its three Cores next to one that stays missing, and starts anew once a key was found', async () => {
      const h = withCores({});
      await h.fetcher.ensureWallets([MEMBER]);
      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
      await h.fetcher.ensureWallets([MEMBER, MEMBER_2]);
      expect(h.syncCalls).toHaveLength(6);

      // The next look brings the first member's key. When that is gone again, it counts as new.
      vi.mocked(h.deps.syncAgentsFromPeer).mockImplementationOnce(async () => { h.recipientKeys.add(member); return complete(75_141); });
      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
      expect([...(await h.fetcher.ensureWallets([MEMBER]))]).toEqual([member]);
      h.recipientKeys.clear();
      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
      await h.fetcher.ensureWallets([MEMBER]);
      expect(h.syncCalls).toHaveLength(9);
    });

    it('allows one such fetch per cooldown', async () => {
      const h = withCores({ [CORE_A]: [MEMBER, MEMBER_2, MEMBER_3, MEMBER_4] });
      await h.fetcher.ensureWallets([MEMBER]);
      h.recipientKeys.clear();
      h.advance(AGENTS_PHONEBOOK_NEW_KEY_SPACING_MS);
      await h.fetcher.ensureWallets([MEMBER_2]);
      expect(h.syncCalls).toHaveLength(2);
      h.recipientKeys.clear();

      h.advance(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS - 1);
      expect(h.fetcher.keySearchUnfinished([MEMBER_3])).toBe(false);
      await h.fetcher.ensureWallets([MEMBER_3]);
      expect(h.syncCalls).toHaveLength(2);

      h.advance(1);
      expect([...(await h.fetcher.ensureWallets([MEMBER_3]))]).toContain(MEMBER_3.toLowerCase());
      h.recipientKeys.clear();
      h.advance(AGENTS_PHONEBOOK_NEW_KEY_SPACING_MS);
      expect([...(await h.fetcher.ensureWallets([MEMBER_4]))]).toContain(MEMBER_4.toLowerCase());
      expect(h.syncCalls).toHaveLength(4);
    });

    it('does not fetch sooner for a peer that is missing', async () => {
      const h = withCores({ [CORE_A]: [MEMBER] });
      await h.fetcher.ensureWallets([MEMBER]);
      h.advance(AGENTS_PHONEBOOK_NEW_KEY_SPACING_MS);
      await h.fetcher.ensureWallets([MEMBER_2], undefined, 'peer');
      expect(h.syncCalls).toHaveLength(1);
    });

    it('is still looking when a caller stops waiting for a running fetch', async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const h = createHarness({ peers: CORES, sync: async () => { await held; return complete(75_141); } });
      const wait = new AbortController();
      const known = h.fetcher.ensureWallets([MEMBER], wait.signal);
      await vi.waitFor(() => expect(h.syncCalls).toHaveLength(1));
      wait.abort();
      await known;
      expect(h.fetcher.keySearchUnfinished([MEMBER])).toBe(true);
      release();
      await h.fetcher.whenIdle();
      expect(h.fetcher.keySearchUnfinished([MEMBER])).toBe(false);
    });
  });

  it('starts no cooldown when no peer could be asked', async () => {
    const h = createHarness({ peers: [], syncAddsWallets: [member] });

    expect([...(await h.fetcher.ensureWallets([MEMBER]))]).toEqual([]);
    expect(h.syncCalls).toHaveLength(0);

    h.peers.push({ peerId: CORE_A, core: true });
    expect([...(await h.fetcher.ensureWallets([MEMBER]))]).toEqual([member]);
    expect(h.syncCalls).toHaveLength(1);
  });
});
