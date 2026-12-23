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
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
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
  chain: MockChainAdapter, id: string, accessPolicy: 0 | 1, options: { private?: boolean } = {},
): Promise<any> {
  created += 1;
  const agent = await DKGAgent.create({ name: `first-publish-${created}`, chainAdapter: chain }) as any;
  agent.node = { peerId: `12D3KooWFirstPublish${created}`, libp2p: { getPeers: () => [] } };
  agent.gossip = {
    subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn(), offMessage: vi.fn(), publish: vi.fn(async () => undefined),
  };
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
    const lookup = vi.spyOn(chain, 'resolveContextGraphIdByNameHash')
      .mockRejectedValueOnce(new Error('no answer from the chain'));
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

  async function registerAs(
    chain: MockChainAdapter, signer: string, id: string, accessPolicy: 0 | 1 = 0,
  ): Promise<string> {
    const own = chain.signerAddress;
    Object.assign(chain, { signerAddress: signer });
    try {
      const { contextGraphId } = await chain.createOnChainContextGraph({
        accessPolicy, publishPolicy: 1, nameHash: ethers.id(id),
      });
      return contextGraphId.toString();
    } finally {
      Object.assign(chain, { signerAddress: own });
    }
  }

  async function status(agent: any, id: string): Promise<string | null> {
    return agent.readLocalContextGraphRegistrationStatus(id);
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
      const stored = await here.store.query(
        `ASK WHERE { GRAPH <${contextGraphMetaGraphUri(id)}> {
          <did:dkg:context-graph:${id}> <${CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE}> "${first.onChainId}"
        } }`,
      );
      expect(stored).toMatchObject({ type: 'boolean', value: true });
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

  it('refuses a name with two numbers, one with the other access policy, and a retired one', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const [twice, policy, retired] = ['twice', 'policy', 'retired'].map((name) => `${owner}/${name}`);
    const here = await nodeWithGraph(chain, twice, 0);
    for (const id of [policy, retired]) {
      await here.createContextGraph({ id, name: id, callerAgentAddress: owner, accessPolicy: 0 });
    }
    await registerAs(chain, owner, twice);
    await registerAs(chain, owner, twice);
    await registerAs(chain, owner, policy, 1);
    const retiredId = BigInt(await registerAs(chain, owner, retired));
    (chain as any).contextGraphs.get(retiredId).active = false;
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    for (const [id, reason] of [[twice, /more than one number/], [policy, /private/], [retired, /not active/]] as const) {
      await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
        .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(reason) });
      expect(await status(here, id)).toBe('unregistered');
    }
    expect(registrations).not.toHaveBeenCalled();
  });

  it('does not take over a number it holds that belongs to another name', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/held`;
    const here = await nodeWithGraph(chain, id, 0);
    const other = await registerAs(chain, owner, `${owner}/other`);
    here.bindSubscriptionOnChainId(id, here.subscribedContextGraphs.get(id), other);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(/another name/) });

    expect(registrations).not.toHaveBeenCalled();
    expect(await status(here, id)).toBe('unregistered');
  });

  it('stops waiting for a lookup that never answers and sends nothing', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const id = `${owner}/silent`;
    const here = await nodeWithGraph(chain, id, 0);
    Object.defineProperty(here, 'chainAuthorityReadBudgets', {
      value: { requestTimeoutMs: 20, coldResolutionTimeoutMs: 20 },
    });
    vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes').mockImplementationOnce(() => new Promise(() => {}));
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');

    await expect(here.registerContextGraph(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', message: expect.stringMatching(/timed out/) });
    expect(registrations).not.toHaveBeenCalled();

    await here.registerContextGraph(id, { callerAgentAddress: owner });
    expect(registrations).toHaveBeenCalledTimes(1);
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
