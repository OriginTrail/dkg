/**
 * #1116 (round 11, reviewer 🟡 #3) — focused UNIT tests for
 * `DKGAgent.ensureRegisteredForPublish`, exercising the two previously-untested
 * branches: (a) stored-option forwarding into registerContextGraph, and (b) the
 * check-then-act RACE-CONFIRM path (swallow vs rethrow).
 *
 * No live daemon / chain — we bind the prototype method to a minimal stub that
 * records the args its dependencies were called with, the same pattern used by
 * `dkg-agent-on-chain-policy.test.ts` / `encrypt-inline-policy.test.ts`.
 */
import { describe, it, expect, vi } from 'vitest';
import { contextGraphNameHashOvertakenError, MockChainAdapter } from '@origintrail-official/dkg-chain';
import { CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { findOwnContextGraphRegistration } from '../src/context-graph-registered-name.js';
import { DKGAgent } from '../src/dkg-agent.js';

type Stub = Record<string, any>;

/** Minimal stub: only the dependencies ensureRegisteredForPublish actually calls.
 * #1085 (R7) — the publish auto-register path reads the create-time policy + PCA
 * directly from the canonical `getStoredContextGraphRegistrationOptions` reader
 * (the caller-shaped shared resolver was removed), so that is the boundary these
 * tests stub. It forwards BOTH stored fields and stays fail-loud. */
function makeStub(overrides: Stub = {}): Stub {
  return {
    getContextGraphOnChainId: async () => null,
    getStoredContextGraphRegistrationOptions: async () => ({}),
    registerContextGraph: async () => undefined,
    ...overrides,
  };
}

function callEnsure(stub: Stub, cgId: string, opts?: { callerAgentAddress?: string }) {
  return (DKGAgent.prototype as any).ensureRegisteredForPublish.call(stub, cgId, opts);
}

describe('DKGAgent.ensureRegisteredForPublish', () => {
  it('short-circuits (no register) when an on-chain id already exists', async () => {
    const registerCalls: any[] = [];
    const stub = makeStub({
      getContextGraphOnChainId: async () => 42n,
      registerContextGraph: async (...a: any[]) => { registerCalls.push(a); },
    });
    await callEnsure(stub, 'cg-already');
    expect(registerCalls.length).toBe(0); // idempotent — no second mint
  });

  it('(a) reads stored options for the EXACT publish cg id, then forwards its publishPolicy / publishAuthorityAccountId + callerAgentAddress into registerContextGraph', async () => {
    const registerCalls: Array<[string, any]> = [];
    const storedReads: any[][] = [];
    const stub = makeStub({
      getContextGraphOnChainId: async () => null, // not yet registered
      getStoredContextGraphRegistrationOptions: async (...a: any[]) => {
        storedReads.push(a);
        return {
          publishPolicy: 1,
          publishAuthorityAccountId: '0x00000000000000000000000000000000000000ab',
        };
      },
      registerContextGraph: async (cgId: string, regOpts: any) => { registerCalls.push([cgId, regOpts]); },
    });

    await callEnsure(stub, 'cg-stored', { callerAgentAddress: '0x00000000000000000000000000000000000000c1' });

    // The publish path reads stored options for the EXACT publish contextGraphId
    // (no body policy exists here) — a regression that queried the wrong CG fails.
    expect(storedReads).toEqual([['cg-stored']]);

    expect(registerCalls.length).toBe(1);
    const [cgId, regOpts] = registerCalls[0];
    expect(cgId).toBe('cg-stored');
    expect(regOpts.publishPolicy).toBe(1);
    expect(regOpts.publishAuthorityAccountId).toBe('0x00000000000000000000000000000000000000ab');
    expect(regOpts.callerAgentAddress).toBe('0x00000000000000000000000000000000000000c1');
  });

  it('(a) omits stored fields that are undefined (does not forward absent options)', async () => {
    const registerCalls: Array<[string, any]> = [];
    const stub = makeStub({
      getStoredContextGraphRegistrationOptions: async () => ({}), // nothing stored
      registerContextGraph: async (cgId: string, regOpts: any) => { registerCalls.push([cgId, regOpts]); },
    });
    await callEnsure(stub, 'cg-bare');
    expect(registerCalls.length).toBe(1);
    const regOpts = registerCalls[0][1];
    expect('publishPolicy' in regOpts).toBe(false);
    expect('publishAuthorityAccountId' in regOpts).toBe(false);
    expect('callerAgentAddress' in regOpts).toBe(false);
  });

  it('(a) FAIL-LOUD: a stored-options read failure PROPAGATES and does NOT register (never mints under a default policy — #1085)', async () => {
    const registerCalls: any[] = [];
    const stub = makeStub({
      getContextGraphOnChainId: async () => null, // not yet registered → proceeds to read stored
      getStoredContextGraphRegistrationOptions: async () => { throw new Error('stored registration-options read failed'); },
      registerContextGraph: async (...a: any[]) => { registerCalls.push(a); },
    });
    // The publish path is fail-loud: a store-read error must surface, not
    // silently register the CG under the DEFAULT policy (that would drop the
    // create-time policy on-chain — exactly the #1085 regression).
    await expect(callEnsure(stub, 'cg-readfail')).rejects.toThrow(/read failed/i);
    expect(registerCalls.length).toBe(0);
  });

  it('(b) race-confirm: registerContextGraph throws "already registered on-chain" AND an id now exists ⇒ RETURNS (swallows)', async () => {
    let onChainIdCalls = 0;
    const stub = makeStub({
      // First call (the pre-check) → null; second call (the race confirm) → truthy.
      getContextGraphOnChainId: async () => {
        onChainIdCalls += 1;
        return onChainIdCalls >= 2 ? 7n : null;
      },
      registerContextGraph: async () => {
        throw new Error('Context graph "cg-race" is already registered on-chain.');
      },
    });

    // Must NOT throw — the concurrent publisher won the race; the CG IS registered.
    await expect(callEnsure(stub, 'cg-race')).resolves.toBeUndefined();
    expect(onChainIdCalls).toBeGreaterThanOrEqual(2); // it re-checked after the throw
  });

  it('(b) race-confirm: "already registered" but the id is STILL falsy ⇒ RETHROWS', async () => {
    const stub = makeStub({
      getContextGraphOnChainId: async () => null, // never resolves to a truthy id
      registerContextGraph: async () => {
        throw new Error('Context graph "cg-noid" is already registered on-chain.');
      },
    });
    await expect(callEnsure(stub, 'cg-noid')).rejects.toThrow(/already registered on-chain/i);
  });

  it('(b) a genuine registration failure (NOT "already registered") always RETHROWS', async () => {
    const stub = makeStub({
      getContextGraphOnChainId: async () => null,
      registerContextGraph: async () => {
        throw new Error('insufficient TRAC to register context graph');
      },
    });
    await expect(callEnsure(stub, 'cg-fail')).rejects.toThrow(/insufficient TRAC/i);
  });
});

/**
 * Two nodes of one owner can both create a graph locally under the same name.
 * The contract does not refuse a second registration of a name, and it cannot
 * be undone, so the first publish has to look the name up on chain.
 */
let created = 0;

async function nodeWithGraph(
  chain: MockChainAdapter, id: string, accessPolicy: 0 | 1,
  { prepare, ...options }: {
    private?: boolean; allowedAgents?: string[]; callerAgentAddress?: string; prepare?: (agent: any) => void;
  } = {},
): Promise<any> {
  created += 1;
  const agent = await DKGAgent.create({ name: `first-publish-${created}`, chainAdapter: chain }) as any;
  agent.node = { peerId: `12D3KooWFirstPublish${created}`, libp2p: { getPeers: () => [] } };
  agent.gossip = {
    subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn(), offMessage: vi.fn(), publish: vi.fn(async () => undefined),
  };
  prepare?.(agent);
  await agent.createContextGraph({ id, name: id, callerAgentAddress: chain.signerAddress, accessPolicy, ...options });
  return agent;
}

describe('first publish into a graph another node of the same owner registered', () => {
  it.each([['public', 0], ['private', 1]] as const)('uses its number and registers nothing (%s)', async (kind, accessPolicy) => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/notes-${kind}`;
    const here = await nodeWithGraph(chain, id, accessPolicy);
    const elsewhere = await nodeWithGraph(chain, id, accessPolicy);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    await elsewhere.registerContextGraph(id, { callerAgentAddress: owner });
    const registeredId = await elsewhere.getContextGraphOnChainId(id);
    expect(registeredId).toBeTruthy();
    expect(registrations).toHaveBeenCalledTimes(1);

    // A lookup without an answer is no proof that the name is free.
    // A private graph has no number before its registration, so only the lookup of the registration itself asks.
    const lookup = kind === 'public'
      ? vi.spyOn(chain, 'resolveContextGraphIdByNameHash') : vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes');
    lookup.mockRejectedValueOnce(new Error('no answer from the chain'));
    await expect(here.ensureRegisteredForPublish(id, { callerAgentAddress: owner })).rejects.toThrow('no answer from the chain');
    expect(registrations).toHaveBeenCalledTimes(1);

    await here.ensureRegisteredForPublish(id, { callerAgentAddress: owner });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(registrations).toHaveBeenCalledTimes(1);
    await expect(here.getContextGraphOnChainId(id)).resolves.toBe(registeredId);
  });

  // The check before the registration asks the chain only for a graph the node
  // is subscribed to. The registration has to find the others itself.
  it.each(['local-only', 'unsubscribed'])('uses its number for a graph that is %s here', async (kind) => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/${kind}`;
    const here = await nodeWithGraph(chain, id, 1, { private: kind === 'local-only' });
    if (kind === 'unsubscribed') here.unsubscribeFromContextGraph(id);
    const elsewhere = await nodeWithGraph(chain, id, 1);
    const { onChainId } = await elsewhere.registerContextGraph(id, { callerAgentAddress: owner });
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    await here.ensureRegisteredForPublish(id, { callerAgentAddress: owner });

    expect(registrations).not.toHaveBeenCalled();
    await expect(here.getContextGraphOnChainId(id)).resolves.toBe(onChainId);
  });

  it('registers a free name with one transaction', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/first`;
    const here = await nodeWithGraph(chain, id, 0);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    await here.ensureRegisteredForPublish(id, { callerAgentAddress: owner });

    expect(registrations).toHaveBeenCalledTimes(1);
  });
});

/** How often the chain was asked for a name, through either lookup. */
function nameLookups(chain: MockChainAdapter): () => number {
  const one = vi.spyOn(chain, 'resolveContextGraphIdByNameHash');
  const many = vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes');
  return () => one.mock.calls.length + many.mock.calls.length;
}

/** The same two nodes, but the second one registers explicitly. */
describe('registering a graph whose name is on chain', () => {
  const STRANGER = '0x2222222222222222222222222222222222222222';
  const MEMBER = '0x3333333333333333333333333333333333333333';

  async function registerAs(
    chain: MockChainAdapter, signer: string, id: string, accessPolicy: 0 | 1 = 0, participantAgents: string[] = [],
  ): Promise<string> {
    const own = chain.signerAddress;
    Object.assign(chain, { signerAddress: signer });
    try {
      const { contextGraphId } = await chain.createOnChainContextGraph({
        accessPolicy, publishPolicy: 1, nameHash: ethers.id(id), participantAgents,
      });
      return contextGraphId.toString();
    } finally {
      Object.assign(chain, { signerAddress: own });
    }
  }

  async function status(agent: any, id: string): Promise<string | null> {
    return agent.readLocalContextGraphRegistrationStatus(id);
  }

  async function storedNumber(agent: any, id: string, onChainId: string): Promise<boolean> {
    const stored = await agent.store.query(
      `ASK WHERE { GRAPH <${contextGraphMetaGraphUri(id)}> {
        <did:dkg:context-graph:${id}> <${CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE}> "${onChainId}"
      } }`,
    );
    return stored.value;
  }

  it.each([['public', 0], ['private', 1]] as const)(
    'takes over the number the same owner registered on another node and sends nothing (%s)',
    async (kind, accessPolicy) => {
      const chain = new MockChainAdapter();
      const owner = chain.signerAddress;
      const id = `${owner}/twice-${kind}`;
      const here = await nodeWithGraph(chain, id, accessPolicy);
      const elsewhere = await nodeWithGraph(chain, id, accessPolicy);
      const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
      const first = await elsewhere.registerContextGraph(id, { callerAgentAddress: owner });
      expect(registrations).toHaveBeenCalledTimes(1);

      const second = await here.registerContextGraph(id, { callerAgentAddress: owner });

      expect(registrations).toHaveBeenCalledTimes(1);
      expect(second).toEqual({ onChainId: first.onChainId, alreadyOnChain: true });
      expect(await status(here, id)).toBe('registered');
      expect(here.subscribedContextGraphs.get(id)?.onChainId).toBe(first.onChainId);
      expect(await storedNumber(here, id, first.onChainId)).toBe(true);
    },
  );

  it('registers a free name with one transaction, after one lookup', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/free`;
    const here = await nodeWithGraph(chain, id, 0);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    const lookups = nameLookups(chain);

    const { onChainId, alreadyOnChain } = await here.registerContextGraph(id, { callerAgentAddress: owner });

    expect(lookups()).toBe(1);
    expect(registrations).toHaveBeenCalledTimes(1);
    expect(alreadyOnChain).toBeUndefined();
    await expect(chain.getContextGraphNameHash(BigInt(onChainId))).resolves.toBe(ethers.id(id));
  });

  it('sends nothing while the lookup has no answer, and registers on the next try', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/no-answer`;
    const here = await nodeWithGraph(chain, id, 0);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    const noAnswer = async () => { throw new Error('no endpoint answered at https://rpc.example/key'); };
    vi.spyOn(chain, 'resolveContextGraphIdByNameHash').mockImplementationOnce(noAnswer);
    vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes').mockImplementationOnce(noAnswer);

    const failure = await here.registerContextGraph(id, { callerAgentAddress: owner }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'chain-name-binding-unavailable' });
    expect(failure.message).toMatch(/nothing was sent/i);
    expect(failure.message).not.toContain('/key');
    expect(registrations).not.toHaveBeenCalled();
    expect(await status(here, id)).toBe('unregistered');

    vi.mocked(chain.resolveContextGraphIdByNameHash).mockRestore();
    await here.registerContextGraph(id, { callerAgentAddress: owner });
    expect(registrations).toHaveBeenCalledTimes(1);
    expect(await status(here, id)).toBe('registered');
  });

  it('looks again when other registrations overtake the lookup, and registers once', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/overtaken`;
    const here = await nodeWithGraph(chain, id, 0);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    const lookups = vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes')
      .mockImplementationOnce(async () => { throw contextGraphNameHashOvertakenError('registry advanced from 2 to 3'); });

    await here.registerContextGraph(id, { callerAgentAddress: owner });

    expect(lookups).toHaveBeenCalledTimes(2);
    expect(registrations).toHaveBeenCalledTimes(1);
    expect(await status(here, id)).toBe('registered');
  });

  it('uses the registration that overtook the lookup when it is the owner\'s own', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/overtaken-by-itself`;
    const here = await nodeWithGraph(chain, id, 0);
    let onChainId = '';
    vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes').mockImplementationOnce(async () => {
      onChainId = await registerAs(chain, owner, id);
      throw contextGraphNameHashOvertakenError('registry advanced from 0 to 1');
    });
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    const registered = await here.registerContextGraph(id, { callerAgentAddress: owner });

    expect(registered).toEqual({ onChainId, alreadyOnChain: true });
    expect(registrations).toHaveBeenCalledTimes(1);
  });

  it('gives up after eight lookups that were all overtaken, and sends nothing', async () => {
    vi.useFakeTimers();
    try {
      let lookups = 0;
      const busy = {
        resolveContextGraphIdsByNameHashes: async () => {
          throw contextGraphNameHashOvertakenError(`registry advanced from ${++lookups} to ${lookups + 1}`);
        },
      };
      const outcome = findOwnContextGraphRegistration(busy, {
        contextGraphId: 'busy', nameHash: ethers.id('busy'), curator: CURATOR, wallet: undefined, accessPolicy: 0,
        namedCurators: async () => [], publishAuthorities: async () => [], localMembers: async () => [], timeoutMs: 20,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(14_000);

      expect(await outcome).toMatchObject({
        code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', message: expect.stringMatching(/nothing was sent.*registry advanced from 8 to 9/),
      });
      expect(lookups).toBe(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends nothing after an answer that leaves the name out', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/left-out`;
    const here = await nodeWithGraph(chain, id, 0);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes').mockResolvedValue(new Map());

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
      reason: 'chain-name-binding-unavailable',
      message: expect.stringMatching(/left the name out/),
    });

    expect(registrations).not.toHaveBeenCalled();
    expect(await status(here, id)).toBe('unregistered');
  });

  it('takes over through a chain adapter that looks up one name at a time', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/one-at-a-time`;
    const here = await nodeWithGraph(chain, id, 0);
    const theirs = await registerAs(chain, owner, id);
    Object.assign(chain, { resolveContextGraphIdsByNameHashes: undefined });
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .resolves.toEqual({ onChainId: theirs, alreadyOnChain: true });

    expect(registrations).not.toHaveBeenCalled();
  });

  it('leaves the graph alone while its number is found but cannot be read', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/unread`;
    const here = await nodeWithGraph(chain, id, 0);
    await registerAs(chain, owner, id);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    // The entry is read a few blocks behind the head, where a new graph is not there yet.
    vi.spyOn(chain, 'readContextGraphStorageRange').mockImplementationOnce(async ({ fromId }) => ({
      storageAddress: STRANGER, anchorBlockNumber: 1, anchorBlockHash: ethers.ZeroHash,
      latestId: fromId - 1n, entries: [], nextId: fromId,
    }));

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'chain-name-binding-unavailable' });
    expect(await status(here, id)).toBe('unregistered');

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .resolves.toMatchObject({ alreadyOnChain: true });
    expect(registrations).not.toHaveBeenCalled();
  });

  // An id without an owner address in it can be registered by anyone, and the
  // contract doesn't compare the address in one that has it.
  it.each(['notes', `${new MockChainAdapter().signerAddress}/notes`])(
    'neither takes over nor repeats a registration by somebody else (%s)',
    async (id) => {
      const chain = new MockChainAdapter();
      const owner = chain.signerAddress;
      const here = await nodeWithGraph(chain, id, 0);
      const theirs = await registerAs(chain, STRANGER, id);
      const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
      const refused = {
        code: 'CONTEXT_GRAPH_NAME_TAKEN',
        // Clients read this phrase as success and go on to publish.
        message: expect.not.stringMatching(/already registered/i),
      };

      await expect(here.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toMatchObject(refused);
      expect(here.subscribedContextGraphs.get(id)?.onChainId).toBeUndefined();

      // The chain event of their registration binds the local graph by name.
      expect(here.bindOnChainContextGraphIdFromNameHash(ethers.id(id), theirs)).toBe(id);
      await expect(here.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toMatchObject(refused);

      expect(registrations).not.toHaveBeenCalled();
      expect(await status(here, id)).toBe('unregistered');
    },
  );

  it('refuses a name with two numbers and one with the other access policy', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const [twice, policy] = ['twice', 'policy'].map((name) => `${owner}/${name}`);
    const here = await nodeWithGraph(chain, twice, 0);
    await here.createContextGraph({ id: policy, name: policy, callerAgentAddress: owner, accessPolicy: 0 });
    await registerAs(chain, owner, twice);
    await registerAs(chain, owner, twice);
    await registerAs(chain, owner, policy, 1);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    for (const [id, reason] of [[twice, /more than one number/], [policy, /private.*subscribe to it/]] as const) {
      await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
        .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(reason) });
      expect(await status(here, id)).toBe('unregistered');
    }
    expect(registrations).not.toHaveBeenCalled();
  });

  // Nobody can use a retired registration, and the contract accepts its name again.
  it.each([
    ['held by this node', true, 'signer'], ['found by name', false, 'signer'], ['of somebody else', false, 'stranger'],
  ] as const)('registers a graph anew when its registration is retired (%s)', async (_kind, held, by) => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/retired`;
    const here = await nodeWithGraph(chain, id, 0);
    const elsewhere = await nodeWithGraph(chain, id, 0);
    const later = await nodeWithGraph(chain, id, 0);
    const retire = (number: string) => { (chain as any).contextGraphs.get(BigInt(number)).active = false; };
    const first = await registerAs(chain, by === 'signer' ? owner : STRANGER, id);
    if (held) here.bindOnChainContextGraphIdFromNameHash(ethers.id(id), first);
    retire(first);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    const { onChainId: second } = await here.registerContextGraph(id, { callerAgentAddress: owner });
    expect(second).not.toBe(first);
    expect(await status(here, id)).toBe('registered');
    expect(registrations).toHaveBeenCalledTimes(1);

    // The name has two numbers now. The one that is not retired is used, and nothing is paid again.
    await expect(elsewhere.registerContextGraph(id, { callerAgentAddress: owner }))
      .resolves.toEqual({ onChainId: second, alreadyOnChain: true });
    expect(registrations).toHaveBeenCalledTimes(1);

    // Both are retired: the name is free again.
    retire(second);
    const { onChainId: third } = await later.registerContextGraph(id, { callerAgentAddress: owner });
    expect([first, second]).not.toContain(third);
    expect(registrations).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['public', 0, 'the wallet'], ['private', 1, 'the wallet'], ['public', 0, 'another curator'], ['private', 1, 'another curator'],
  ] as const)('finds its own transaction that was mined after an unknown outcome (%s, %i, by %s)', async (kind, accessPolicy, by) => {
    const chain = new MockChainAdapter();
    const curator = by === 'the wallet' ? chain.signerAddress : CURATOR;
    const id = `late-${kind}`;
    const here = await nodeWithGraph(chain, id, accessPolicy, { callerAgentAddress: curator });
    const send = chain.createOnChainContextGraph.bind(chain);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph').mockImplementation(async (params) => {
      await send(params);
      throw new Error('receipt lookup failed after broadcast');
    });
    await expect(here.registerContextGraph(id, { callerAgentAddress: curator })).rejects.toThrow('receipt lookup failed');
    expect(await status(here, id)).toBe('pending');

    await expect(here.registerContextGraph(id, { callerAgentAddress: curator })).resolves.toMatchObject({ onChainId: '1' });
    expect(await status(here, id)).toBe('registered');
    expect(registrations).toHaveBeenCalledTimes(1);
  });

  it.each([['public', 0], ['private', 1]] as const)('says which wallet has its own late registration after a wallet change (%s)', async (kind, accessPolicy) => {
    const chain = new MockChainAdapter();
    const before = chain.signerAddress;
    const id = `late-wallet-${kind}`;
    const here = await nodeWithGraph(chain, id, accessPolicy, { callerAgentAddress: CURATOR });
    const send = chain.createOnChainContextGraph.bind(chain);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph').mockImplementation(async (params) => {
      await send(params);
      throw new Error('receipt lookup failed after broadcast');
    });
    const register = () => here.registerContextGraph(id, { callerAgentAddress: CURATOR });
    await expect(register()).rejects.toThrow('receipt lookup failed');

    Object.assign(chain, { signerAddress: STRANGER });
    const refused = await register().catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN' });
    expect(refused.message).toContain(`registered by ${before}.`);
    expect(refused.message).toContain(`If this node registered with ${before} before, let it use that wallet again and register again`);
    expect(refused.message).toMatch(/Otherwise create the graph under another id\. An earlier registration.*may still be mined/);
    expect(await status(here, id)).toBe('pending');

    Object.assign(chain, { signerAddress: before });
    await expect(register()).resolves.toMatchObject({ onChainId: '1' });
    expect(await status(here, id)).toBe('registered');
    expect(registrations).toHaveBeenCalledTimes(1);
  });

  it('checks who owns the only registration of a name that is not retired', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/retired-here`;
    const here = await nodeWithGraph(chain, id, 0);
    const mine = await registerAs(chain, owner, id);
    (chain as any).contextGraphs.get(BigInt(mine)).active = false;
    await registerAs(chain, STRANGER, id);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(/registered by 0x2{40}/) });
    expect(registrations).not.toHaveBeenCalled();
  });

  it('gives the live read of a registration it found the time of a point read', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/slow`;
    const here = await nodeWithGraph(chain, id, 0);
    const theirs = await registerAs(chain, owner, id);
    const live = vi.spyOn(chain, 'getContextGraphLiveAuthority');

    await here.registerContextGraph(id, { callerAgentAddress: owner });

    expect(live).toHaveBeenCalledWith(BigInt(theirs), expect.objectContaining({ policy: 'pointRead' }));
  });

  it.each([
    ['belongs to another name', 'other', /another name.*not the id\. Restart the node.* register again\.$/],
    // As after the reset of a test chain, where the same wallet can hold another graph under the old number.
    ['has no name on chain', undefined, /no name on chain.*does not say which graph/],
  ])('does not take over a number it holds that %s', async (_kind, name, reason) => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/held`;
    const here = await nodeWithGraph(chain, id, 0);
    const other = name === undefined
      ? (await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1 })).contextGraphId.toString()
      : await registerAs(chain, owner, `${owner}/${name}`);
    here.bindSubscriptionOnChainId(id, here.subscribedContextGraphs.get(id), other);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(reason) });

    expect(registrations).not.toHaveBeenCalled();
    expect(await status(here, id)).toBe('unregistered');
  });

  // The participants on chain get the content of a private graph, whatever this node allows.
  it.each([
    ['on chain only', [MEMBER, STRANGER], [], /on chain only: 0x3{40}, 0x2{40}\. /i],
    ['on this node only', [], [MEMBER], /on this node only: 0x3{40}\. /i],
  ] as const)('does not take over a private registration with other participants (%s)', async (_kind, onlyThere, onlyHere, difference) => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/members`;
    const here = await nodeWithGraph(chain, id, 1, { private: true, allowedAgents: [...onlyHere] });
    const theirs = await registerAs(chain, owner, id, 1, [owner, ...onlyThere]);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    const refused = { code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(difference) };

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toMatchObject(refused);
    await expect(here.ensureRegisteredForPublish(id, { callerAgentAddress: owner })).rejects.toMatchObject(refused);
    expect(here.subscribedContextGraphs.get(id)?.onChainId).toBeUndefined();
    expect(await status(here, id)).toBe('unregistered');

    // A number that a chain event has bound gets the same check.
    here.applyOnChainContextGraphObservation({
      contextGraphId: theirs, owner, accessPolicy: 1, publishPolicy: 0, nameHash: ethers.id(id), observedAtBlock: 1,
    }, { source: 'event' });
    expect(here.subscribedContextGraphs.get(id)?.onChainId).toBe(theirs);
    await expect(here.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toMatchObject(refused);
    expect(await status(here, id)).toBe('unregistered');

    // What the message advises: make the two lists the same, then register again.
    for (const agent of [...onlyThere, ...onlyHere]) await here.removeAgentFromContextGraph(id, agent, owner);
    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .resolves.toEqual({ onChainId: theirs, alreadyOnChain: true });
    await expect(chain.getContextGraphParticipantAgents(BigInt(theirs))).resolves.toEqual([owner]);
    await expect(here.getContextGraphAgentGateAddresses(id)).resolves.toEqual([owner]);
    expect(registrations).not.toHaveBeenCalled();
  });

  // Several curators can share the wallet that signs their nodes' registrations.
  const CURATOR = ethers.getAddress(`0x${'4a'.repeat(20)}`);
  const OTHER_CURATOR = ethers.getAddress(`0x${'5b'.repeat(20)}`);

  /** `CURATOR`'s graph `id`, and a registration of the same name and participants by the shared wallet. */
  async function sharedWallet(id: string, accessPolicy: 0 | 1) {
    const chain = new MockChainAdapter();
    const members = [CURATOR, OTHER_CURATOR];
    const here = await nodeWithGraph(chain, id, accessPolicy, {
      callerAgentAddress: CURATOR, ...(accessPolicy === 1 ? { allowedAgents: members } : {}),
      // The operator may use the address of a further agent of the node, which is gone afterwards.
      prepare: (agent) => {
        agent.defaultAgentAddress = CURATOR;
        agent.localAgents.set(OTHER_CURATOR, { agentAddress: OTHER_CURATOR });
      },
    });
    here.localAgents.delete(OTHER_CURATOR);
    const theirs = await registerAs(chain, chain.signerAddress, id, accessPolicy, accessPolicy === 1 ? members : []);
    return { here, theirs, registrations: vi.spyOn(chain, 'createOnChainContextGraph') };
  }

  it.each([
    ['public', 'the id', 0], ['private', 'the id', 1], ['public', 'the metadata', 0], ['private', 'the metadata', 1],
  ] as const)('does not take over what the shared wallet registered for another curator (%s, named by %s)', async (_kind, source, accessPolicy) => {
    const id = source === 'the id' ? `${OTHER_CURATOR.toLowerCase()}/shared` : 'shared';
    const { here, theirs, registrations } = await sharedWallet(id, accessPolicy);
    if (source === 'the metadata') {
      await here.store.insert([{
        subject: `did:dkg:context-graph:${id}`, predicate: DKG_ONTOLOGY.DKG_CURATOR,
        object: `did:dkg:agent:${OTHER_CURATOR}`, graph: contextGraphMetaGraphUri(id),
      }]);
      here.contextGraphMetaProjection.markDirty(id);
    }
    const refused = { code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(/names 0x(5b){20} as its curator, not 0x(4a){20}/i) };

    await expect(here.registerContextGraph(id, { callerAgentAddress: CURATOR })).rejects.toMatchObject(refused);
    here.bindOnChainContextGraphIdFromNameHash(ethers.id(id), theirs);
    await expect(here.registerContextGraph(id, { callerAgentAddress: CURATOR })).rejects.toMatchObject(refused);

    expect(await status(here, id)).toBe('unregistered');
    expect(registrations).not.toHaveBeenCalled();
  });

  it.each([
    ['public', `${CURATOR.toLowerCase()}/shared`, 0], ['private', `${CURATOR}/shared`, 1], ['private', 'shared', 1],
  ] as const)('takes over what the shared wallet registered when nothing names another curator (%s, %s)', async (_kind, id, accessPolicy) => {
    const { here, theirs, registrations } = await sharedWallet(id, accessPolicy);

    await expect(here.registerContextGraph(id, { callerAgentAddress: CURATOR }))
      .resolves.toEqual({ onChainId: theirs, alreadyOnChain: true });
    expect(registrations).not.toHaveBeenCalled();
  });

  it('names only the first of many participants', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/many`;
    const here = await nodeWithGraph(chain, id, 1);
    const others = [1, 2, 3, 4, 5].map((n) => ethers.getAddress(ethers.toBeHex(n, 20)));
    await registerAs(chain, owner, id, 1, [owner, ...others]);

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_NAME_TAKEN',
      message: expect.stringContaining(`On chain only: ${others.slice(0, 3).join(', ')} and 2 more.`),
    });
  });

  // The entry is read at the finality anchor, which can be some blocks behind.
  it.each([
    ['given to somebody else', { manager: STRANGER }, 0],
    ['retired', { active: false }, 1],
  ] as const)('does not take over a registration that was %s since the anchor block', async (_kind, change, registeredAnew) => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/changed`;
    const here = await nodeWithGraph(chain, id, 0);
    const theirs = await registerAs(chain, owner, id);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    const before = await chain.readContextGraphStorageRange({ fromId: BigInt(theirs), maxIds: 1 });
    const anchored = vi.spyOn(chain, 'readContextGraphStorageRange').mockResolvedValue(before);
    Object.assign((chain as any).contextGraphs.get(BigInt(theirs)), change);

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'chain-name-binding-unavailable' });
    expect(await status(here, id)).toBe('unregistered');

    expect(registrations).not.toHaveBeenCalled();

    // Once the settled block says the same, the answer is final.
    anchored.mockRestore();
    const settled = here.registerContextGraph(id, { callerAgentAddress: owner });
    if (registeredAnew) await expect(settled).resolves.not.toHaveProperty('alreadyOnChain');
    else {
      await expect(settled).rejects.toMatchObject({
        code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(/registered by 0x2{40}/),
      });
    }
    expect(registrations).toHaveBeenCalledTimes(registeredAnew);
  });

  it('waits for the anchor block when the registration has only just become the owner\'s', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/received`;
    const here = await nodeWithGraph(chain, id, 0);
    const theirs = await registerAs(chain, STRANGER, id);
    const before = await chain.readContextGraphStorageRange({ fromId: BigInt(theirs), maxIds: 1 });
    vi.spyOn(chain, 'readContextGraphStorageRange').mockResolvedValueOnce(before);
    (chain as any).contextGraphs.get(BigInt(theirs)).manager = owner;

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' });
    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .resolves.toEqual({ onChainId: theirs, alreadyOnChain: true });
  });

  // Another try can't change what an adapter is able to read.
  it.each([
    ['has no such read', undefined],
    ['leaves the owner out', async () => ({ active: true, accessPolicy: 0, participantAgents: [] })],
  ])('does not take over through a chain adapter that %s', async (_kind, getContextGraphLiveAuthority) => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/no-live-read`;
    const here = await nodeWithGraph(chain, id, 0);
    await registerAs(chain, owner, id);
    Object.assign(chain, { getContextGraphLiveAuthority });

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(/cannot read who owns/) });
  });

  it('refuses the first publish of a private graph whose name somebody else registered', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/first-publish`;
    const here = await nodeWithGraph(chain, id, 1, { private: true });
    await registerAs(chain, STRANGER, id, 1, [STRANGER, owner]);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    await expect(here.ensureRegisteredForPublish(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(/registered by 0x2{40}/) });

    expect(registrations).not.toHaveBeenCalled();
    expect(here.subscribedContextGraphs.get(id)?.onChainId).toBeUndefined();
    await expect(here.getContextGraphAgentGateAddresses(id)).resolves.toEqual([owner]);
  });

  // Nothing was sent, so nothing is pending: the next try checks everything again.
  it.each(['the number', 'the flush', 'the status'])('repeats a takeover after the store failed to write %s', async (failing) => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/store-failure`;
    const here = await nodeWithGraph(chain, id, 1);
    const theirs = await registerAs(chain, owner, id, 1, [owner]);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    const { store } = here;
    const broken = new Proxy(store, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          const text = JSON.stringify(args, (_name, item) => (typeof item === 'bigint' ? `${item}` : item)) ?? '';
          const writes = key === 'insert' || key === 'update' || key === 'updateWithTouchedGraphs';
          if (failing === 'the number' && writes && text.includes('OnChainId')) throw new Error('disk full');
          if (failing === 'the status' && writes && /\\"registered\\"/.test(text)) throw new Error('disk full');
          if (failing === 'the flush' && key === 'flush') throw new Error('disk full');
          return value.apply(target, args);
        };
      },
    });
    here.store = broken;

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toThrow('disk full');

    here.store = store;
    // The number that is stored already gives nobody access, and does not bind the graph.
    expect(await storedNumber(here, id, theirs)).toBe(failing !== 'the number');
    expect(await status(here, id)).toBe('unregistered');
    await expect(here.getContextGraphAgentGateAddresses(id)).resolves.toEqual([owner]);
    // The second try is no shortcut: a participant that was added meanwhile is noticed.
    (chain as any).contextGraphs.get(BigInt(theirs)).participantAgents.push(STRANGER);
    await expect(here.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN' });
    (chain as any).contextGraphs.get(BigInt(theirs)).participantAgents.pop();
    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .resolves.toEqual({ onChainId: theirs, alreadyOnChain: true });
    expect(await status(here, id)).toBe('registered');
    expect(registrations).not.toHaveBeenCalled();
  });

  it('stops waiting for a lookup that never answers', async () => {
    let lookupSignal: AbortSignal | undefined;
    const silent = {
      resolveContextGraphIdsByNameHashes: (_names: readonly string[], options?: { signal?: AbortSignal }) => {
        lookupSignal = options?.signal;
        return new Promise<never>(() => {});
      },
    };
    const claim = {
      contextGraphId: 'silent', nameHash: ethers.id('silent'), curator: CURATOR, wallet: undefined, accessPolicy: 0,
      namedCurators: async () => [], publishAuthorities: async () => [], localMembers: async () => [], timeoutMs: 20,
    };

    await expect(findOwnContextGraphRegistration(silent, claim, 20)).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', message: expect.stringMatching(/timed out/),
    });
    expect(lookupSignal?.aborted).toBe(true);
  });

  it('registers as before through a chain adapter that cannot look names up', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/no-lookup`;
    const here = await nodeWithGraph(chain, id, 0);
    Object.assign(chain, { resolveContextGraphIdByNameHash: undefined, resolveContextGraphIdsByNameHashes: undefined });
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    await here.registerContextGraph(id, { callerAgentAddress: owner });

    expect(registrations).toHaveBeenCalledTimes(1);
    expect(await status(here, id)).toBe('registered');
  });
});
