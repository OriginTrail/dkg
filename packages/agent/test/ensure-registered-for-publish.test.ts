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
describe('first publish into a graph another node of the same owner registered', () => {
  let created = 0;

  async function nodeWithGraph(chain: MockChainAdapter, id: string, accessPolicy: 0 | 1): Promise<any> {
    created += 1;
    const agent = await DKGAgent.create({ name: `first-publish-${created}`, chainAdapter: chain }) as any;
    agent.node = { peerId: `12D3KooWFirstPublish${created}`, libp2p: { getPeers: () => [] } };
    agent.gossip = { subscribe: vi.fn(), onMessage: vi.fn(), publish: vi.fn(async () => undefined) };
    await agent.createContextGraph({ id, name: id, callerAgentAddress: chain.signerAddress, accessPolicy });
    return agent;
  }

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
});
