// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';
import {
  MockChainAdapter,
  type CreateOnChainContextGraphParams,
  type CreateOnChainContextGraphResult,
} from
  '@origintrail-official/dkg-chain';
import {
  DKG_ONTOLOGY,
  contextGraphMetaGraphUri,
} from '@origintrail-official/dkg-core';
import {
  StoreSchedulerBusyError,
  type Quad,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';

type RegistrationAgent = DKGAgent & {
  store: TripleStore;
  registerContextGraphOnChain:
    (params: CreateOnChainContextGraphParams) => Promise<CreateOnChainContextGraphResult>;
};

function successfulRegistration(id = 42n): CreateOnChainContextGraphResult {
  return {
    hash: `0x${'42'.repeat(32)}`,
    blockNumber: 10,
    txIndex: 0,
    success: true,
    contextGraphId: id,
  };
}

async function registrationStatus(agent: RegistrationAgent, id: string): Promise<string | undefined> {
  const result = await agent.store.query(`
    SELECT ?status WHERE {
      GRAPH <${contextGraphMetaGraphUri(id)}> {
        <did:dkg:context-graph:${id}> <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> ?status
      }
    } LIMIT 1
  `);
  return result.type === 'bindings'
    ? result.bindings[0]?.['status']?.replace(/^"|"$/g, '')
    : undefined;
}

// The fixture graph is private, so its recovery binding lives only in its own
// `_meta`, like the rest of its metadata.
async function hasOnChainBinding(agent: RegistrationAgent, id: string): Promise<boolean> {
  const result = await agent.store.query(`
    ASK WHERE {
      GRAPH <${contextGraphMetaGraphUri(id)}> {
        <did:dkg:context-graph:${id}>
          <${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId> ?onChainId
      }
    }
  `);
  return result.type === 'boolean' && result.value;
}

async function bareAgent(id: string): Promise<{
  agent: RegistrationAgent;
  chain: MockChainAdapter;
}> {
  const chain = new MockChainAdapter();
  const agent = await DKGAgent.create({
    name: `registration-transition-${id}`,
    chainAdapter: chain,
  }) as RegistrationAgent;
  (agent as unknown as { node: unknown }).node = {
    peerId: `12D3KooWRegistrationTransition${id}`,
    libp2p: { getPeers: () => [] },
  };
  (agent as unknown as { gossip: unknown }).gossip = {
    subscribe: vi.fn(),
    onMessage: vi.fn(),
    publish: vi.fn(async () => undefined),
  };
  return { agent, chain };
}

async function fixture(id: string): Promise<{
  agent: RegistrationAgent;
  chain: MockChainAdapter;
  ownerAddress: string;
}> {
  const { agent, chain } = await bareAgent(id);
  const ownerAddress = chain.signerAddress;
  await agent.createContextGraph({
    id,
    name: id,
    private: true,
    callerAgentAddress: ownerAddress,
  });
  return { agent, chain, ownerAddress };
}

describe('Context Graph registration durability transition', () => {
  it('looks a fresh local-first name up once, before it sends the registration', async () => {
    const id = 'registration-fresh-local-first';
    const { agent, chain, ownerAddress } = await fixture(id);
    const resolveNameHash = vi.spyOn(chain, 'resolveContextGraphIdByNameHash');
    const resolveNameHashes = vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes');
    agent.registerContextGraphOnChain = vi.fn(async () => {
      expect(resolveNameHashes).toHaveBeenCalledTimes(1);
      const duringRegistration = await agent.resolveContextGraphRegistrationBinding(id);
      expect(duringRegistration).toMatchObject({
        kind: 'unavailable',
        reason: 'local-chain-binding-unavailable',
      });
      return successfulRegistration();
    });

    await agent.registerContextGraph(id, { callerAgentAddress: ownerAddress });

    expect(agent.registerContextGraphOnChain).toHaveBeenCalledTimes(1);
    expect(resolveNameHashes).toHaveBeenCalledTimes(1);
    expect(resolveNameHash).not.toHaveBeenCalled();
  });

  it('flushes pending before chain submission and bindings before registered', async () => {
    const id = 'registration-order';
    const { agent, ownerAddress } = await fixture(id);
    const events: string[] = [];
    const originalFlush = agent.store.flush?.bind(agent.store);
    agent.store.flush = async () => {
      events.push(
        `flush:${await registrationStatus(agent, id)}:${await hasOnChainBinding(agent, id)}`,
      );
      await originalFlush?.();
    };
    agent.registerContextGraphOnChain = vi.fn(async () => {
      events.push('chain');
      return successfulRegistration();
    });

    await agent.registerContextGraph(id, { callerAgentAddress: ownerAddress });

    expect(events.slice(0, 4)).toEqual([
      'flush:pending:false',
      'chain',
      'flush:pending:true',
      'flush:registered:true',
    ]);
  });

  it('rejects a duplicate registration while the first attempt owns the transition', async () => {
    const id = 'registration-duplicate-in-flight';
    const { agent, ownerAddress } = await fixture(id);
    agent.registerContextGraphOnChain = vi.fn(async () => successfulRegistration());
    agent.contextGraphRegistrationsInFlight.add(id);

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toThrow(`Context graph "${id}" registration is already in flight`);

    expect(agent.registerContextGraphOnChain).not.toHaveBeenCalled();
    agent.contextGraphRegistrationsInFlight.delete(id);
  });

  // One registration reads that the graph is unregistered and is held there, while another one runs from start to end.
  it.each([
    { outcome: 'an unknown outcome', left: 'pending', second: 'has a pending registration outcome' },
    { outcome: 'success', left: 'registered', second: 'is already registered on-chain' },
  ])('sends nothing after another registration ran and ended with $outcome meanwhile', async ({ left, second }) => {
    const id = `registration-overtaken-${left}`;
    const { agent, ownerAddress } = await fixture(id);
    const sent = vi.fn(async () => {
      if (left === 'pending') throw new Error('timeout waiting for the receipt');
      return successfulRegistration();
    });
    agent.registerContextGraphOnChain = sent;
    const originalQuery = agent.store.query.bind(agent.store);
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    let reachedHold!: () => void;
    const holding = new Promise<void>((resolve) => { reachedHold = resolve; });
    let holds = 0;
    agent.store.query = async (sparql, options) => {
      if (options?.source === 'agent.contextGraph.register.description' && (holds += 1) === 1) {
        reachedHold();
        await held;
      }
      return originalQuery(sparql, options);
    };

    const first = agent.registerContextGraph(id, { callerAgentAddress: ownerAddress });
    await holding;
    const other = agent.registerContextGraph(id, { callerAgentAddress: ownerAddress });
    if (left === 'pending') await expect(other).rejects.toThrow('timeout waiting for the receipt');
    else await expect(other).resolves.toMatchObject({ onChainId: '42' });
    expect(await registrationStatus(agent, id)).toBe(left);
    const looksAgain = vi.spyOn(agent, 'scheduleRfc64CatalogResponsibilityReconciliationV1');
    letGo();

    await expect(first).rejects.toThrow(second);
    // The catalog stepped back while the overtaken one read the status again.
    expect(looksAgain).toHaveBeenCalledWith(id);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(await registrationStatus(agent, id)).toBe(left);
    expect(agent.contextGraphRegistrationsInFlight.has(id)).toBe(false);
  });

  it('is free for the next try when the status cannot be read again', async () => {
    const id = 'registration-status-unreadable';
    const { agent, ownerAddress } = await fixture(id);
    agent.registerContextGraphOnChain = vi.fn(async () => successfulRegistration());
    const readStatus = agent.readLocalContextGraphRegistrationStatus.bind(agent);
    let reads = 0;
    agent.readLocalContextGraphRegistrationStatus = async (contextGraphId) => {
      if (contextGraphId === id && (reads += 1) === 2) throw new Error('status read failed');
      return readStatus(contextGraphId);
    };
    const looksAgain = vi.spyOn(agent, 'scheduleRfc64CatalogResponsibilityReconciliationV1');

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress })).rejects.toThrow('status read failed');
    expect(looksAgain).toHaveBeenCalledWith(id);
    expect(agent.registerContextGraphOnChain).not.toHaveBeenCalled();
    expect(agent.contextGraphRegistrationsInFlight.has(id)).toBe(false);

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress })).resolves.toMatchObject({ onChainId: '42' });
  });

  it('restores pending when the final registered marker cannot be committed', async () => {
    const id = 'registration-final-marker-failure';
    const { agent, ownerAddress } = await fixture(id);
    agent.registerContextGraphOnChain = vi.fn(async () => successfulRegistration());
    const originalUpdate = agent.store.update?.bind(agent.store);
    expect(originalUpdate).toBeTypeOf('function');
    agent.store.update = async (sparql, options) => {
      if (
        options?.source === 'agent.contextGraph.registrationStatus.persist'
        && sparql.includes('"registered"')
      ) {
        throw new Error('registered status commit unavailable');
      }
      await originalUpdate!(sparql, options);
    };

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toThrow('registered status commit unavailable');

    expect(await registrationStatus(agent, id)).toBe('pending');
    expect(await hasOnChainBinding(agent, id)).toBe(true);
  });

  it('waits out a busy store at the create existence check', async () => {
    const id = 'registration-busy-create';
    const { agent, chain } = await bareAgent(id);
    const graphUri = `did:dkg:context-graph:${id}`;
    let refusals = 0;
    const originalQuery = agent.store.query.bind(agent.store);
    agent.store.query = async (sparql, options) => {
      if (options?.source === 'agent.contextGraph.exists' && sparql.includes(`<${graphUri}>`) && refusals === 0) {
        refusals += 1;
        throw new StoreSchedulerBusyError('queue_full', 'normal', options.source);
      }
      return originalQuery(sparql, options);
    };

    await agent.createContextGraph({
      id,
      name: id,
      private: true,
      callerAgentAddress: chain.signerAddress,
    });

    expect(refusals).toBe(1);
    await expect(agent.contextGraphExists(id)).resolves.toBe(true);
  });

  it('ends a create whose declaration write is refused, so a competing create keeps its own metadata', async () => {
    const id = 'registration-busy-create-competing';
    const { agent, chain } = await bareAgent(id);
    const graphUri = `did:dkg:context-graph:${id}`;
    const declaration = (quads: Quad[]) => quads.some(
      (quad) => quad.subject === graphUri && quad.predicate === DKG_ONTOLOGY.RDF_TYPE,
    );
    let refusals = 0;
    const originalInsert = agent.store.insert.bind(agent.store);
    agent.store.insert = async (quads: Quad[], options) => {
      if (declaration(quads) && refusals === 0) {
        refusals += 1;
        throw new StoreSchedulerBusyError('queue_full', 'normal', 'insert');
      }
      await originalInsert(quads, options);
    };
    const create = (name: string) => agent.createContextGraph({
      id,
      name,
      private: true,
      callerAgentAddress: chain.signerAddress,
    });

    await expect(create('first request')).rejects.toMatchObject({
      code: 'STORE_SCHEDULER_BUSY',
      reason: 'queue_full',
    });
    await expect(agent.contextGraphExists(id)).resolves.toBe(false);
    await create('second request');
    await expect(create('third request')).rejects.toThrow(`Context graph "${id}" already exists`);

    const names = await agent.store.query(`
      SELECT ?name WHERE { GRAPH ?g { <${graphUri}> <${DKG_ONTOLOGY.SCHEMA_NAME}> ?name } }
    `);
    expect(names.type === 'bindings'
      ? names.bindings.map((binding) => binding['name']?.replace(/^"|"$/g, ''))
      : []).toEqual(['second request']);
    expect(refusals).toBe(1);
  });

  it('waits out a busy store before the pending marker and submits one transaction', async () => {
    const id = 'registration-busy-pending-marker';
    const { agent, ownerAddress } = await fixture(id);
    const events: string[] = [];
    agent.registerContextGraphOnChain = vi.fn(async () => {
      events.push(`chain:${await registrationStatus(agent, id)}`);
      return successfulRegistration();
    });
    const originalUpdate = agent.store.update?.bind(agent.store);
    expect(originalUpdate).toBeTypeOf('function');
    agent.store.update = async (sparql, options) => {
      if (
        options?.source === 'agent.contextGraph.registrationStatus.persist'
        && sparql.includes('"pending"')
        && events.filter((event) => event === 'refused').length < 2
      ) {
        events.push('refused');
        throw new StoreSchedulerBusyError('queue_full', 'normal', options.source);
      }
      await originalUpdate!(sparql, options);
    };

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .resolves.toMatchObject({ onChainId: '42' });

    expect(events).toEqual(['refused', 'refused', 'chain:pending']);
    expect(agent.registerContextGraphOnChain).toHaveBeenCalledOnce();
    expect(await registrationStatus(agent, id)).toBe('registered');
  });

  it('completes a mined registration when the store is briefly busy for its bindings', async () => {
    const id = 'registration-busy-after-chain';
    const { agent, ownerAddress } = await fixture(id);
    agent.registerContextGraphOnChain = vi.fn(async () => successfulRegistration());
    const refused: string[] = [];
    const originalInsert = agent.store.insert.bind(agent.store);
    agent.store.insert = async (quads: Quad[], options) => {
      if (
        refused.length === 0
        && quads.some((quad) => quad.predicate === `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`)
      ) {
        refused.push('binding');
        throw new StoreSchedulerBusyError('queue_full', 'normal', 'insert');
      }
      await originalInsert(quads, options);
    };
    const originalUpdate = agent.store.update?.bind(agent.store);
    expect(originalUpdate).toBeTypeOf('function');
    agent.store.update = async (sparql, options) => {
      if (
        options?.source === 'agent.contextGraph.registrationStatus.persist'
        && sparql.includes('"registered"')
        && !refused.includes('registered')
      ) {
        refused.push('registered');
        throw new StoreSchedulerBusyError('queue_wait_timeout', 'normal', options.source);
      }
      await originalUpdate!(sparql, options);
    };

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .resolves.toMatchObject({ onChainId: '42' });

    expect(refused).toEqual(['binding', 'registered']);
    expect(agent.registerContextGraphOnChain).toHaveBeenCalledOnce();
    expect(await registrationStatus(agent, id)).toBe('registered');
    expect(await hasOnChainBinding(agent, id)).toBe(true);
  });

  it('stays pending until a refused binding flush succeeds, then registers once', async () => {
    const id = 'registration-busy-binding-flush';
    const { agent, ownerAddress } = await fixture(id);
    const events: string[] = [];
    agent.registerContextGraphOnChain = vi.fn(async () => {
      events.push('chain');
      return successfulRegistration();
    });
    const originalFlush = agent.store.flush?.bind(agent.store);
    agent.store.flush = async () => {
      const state = `${await registrationStatus(agent, id)}:${await hasOnChainBinding(agent, id)}`;
      if (events.includes('chain') && !events.some((event) => event.startsWith('refused'))) {
        events.push(`refused:${state}`);
        throw new StoreSchedulerBusyError('queue_full', 'normal', 'flush');
      }
      events.push(`flush:${state}`);
      await originalFlush?.();
    };

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .resolves.toMatchObject({ onChainId: '42' });

    expect(events.slice(0, 5)).toEqual([
      'flush:pending:false',
      'chain',
      'refused:pending:true',
      'flush:pending:true',
      'flush:registered:true',
    ]);
    expect(agent.registerContextGraphOnChain).toHaveBeenCalledOnce();
    expect(await registrationStatus(agent, id)).toBe('registered');
    expect(await hasOnChainBinding(agent, id)).toBe(true);
  });

  it('restores unregistered after a definitive mined revert', async () => {
    const id = 'registration-revert';
    const { agent, ownerAddress } = await fixture(id);
    const events: string[] = [];
    const originalFlush = agent.store.flush?.bind(agent.store);
    agent.store.flush = async () => {
      events.push(`flush:${await registrationStatus(agent, id)}`);
      await originalFlush?.();
    };
    const revert = Object.assign(new Error('registration reverted'), {
      code: 'CALL_EXCEPTION',
      receipt: { status: 0 },
    });
    agent.registerContextGraphOnChain = vi.fn(async () => {
      events.push('chain');
      throw revert;
    });

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toBe(revert);

    expect(events).toEqual(['flush:pending', 'chain', 'flush:unregistered']);
    expect(await registrationStatus(agent, id)).toBe('unregistered');
  });

  it('retains pending after an ambiguous submission failure', async () => {
    const id = 'registration-ambiguous';
    const { agent, ownerAddress } = await fixture(id);
    const ambiguous = new Error('submission outcome unavailable');
    agent.registerContextGraphOnChain = vi.fn(async () => { throw ambiguous; });

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toBe(ambiguous);

    expect(await registrationStatus(agent, id)).toBe('pending');

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toThrow(`Context graph "${id}" has a pending registration outcome`);
    expect(agent.registerContextGraphOnChain).toHaveBeenCalledOnce();
  });

  it('reconciles a late chain success after an ambiguous registration outcome', async () => {
    const id = 'registration-ambiguous-late-success';
    const { agent, chain, ownerAddress } = await fixture(id);
    const createOnChain = chain.createOnChainContextGraph.bind(chain);
    const ambiguous = new Error('receipt lookup failed after broadcast');
    agent.registerContextGraphOnChain = vi.fn(async (params) => {
      await createOnChain(params);
      throw ambiguous;
    });

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toBe(ambiguous);
    expect(await registrationStatus(agent, id)).toBe('pending');
    expect(await hasOnChainBinding(agent, id)).toBe(false);
    await expect(chain.resolveContextGraphIdByNameHash(
      agent.contextGraphNameCommitment(id),
    )).resolves.toBe(1n);
    await expect(chain.isContextGraphActiveOnChain(1n)).resolves.toBe(true);

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .resolves.toEqual({ onChainId: '1', txHash: undefined });

    expect(agent.registerContextGraphOnChain).toHaveBeenCalledOnce();
    expect(await registrationStatus(agent, id)).toBe('registered');
    expect(await hasOnChainBinding(agent, id)).toBe(true);
    expect(agent.subscribedContextGraphs.get(id)?.onChainId).toBe('1');
  });

  // The first transaction of this node may never be mined, or only after somebody else's.
  it.each([
    ['somebody else', (owner: string, other: string) => ({ by: other, participantAgents: [other, owner] }), /registered by 0x2{40}/],
    ['the same owner for other participants', (owner: string, other: string) => ({ by: owner, participantAgents: [owner, other] }), /participants/],
  ])('keeps pending and sends nothing when the name was registered by %s', async (_kind, theirs, reason) => {
    const id = 'registration-ambiguous-taken';
    const { agent, chain, ownerAddress } = await fixture(id);
    const { by, participantAgents } = theirs(ownerAddress, `0x${'22'.repeat(20)}`);
    const createOnChain = chain.createOnChainContextGraph.bind(chain);
    let submitted: CreateOnChainContextGraphParams | undefined;
    agent.registerContextGraphOnChain = vi.fn(async (params) => {
      submitted = params;
      throw new Error('submission outcome unavailable');
    });
    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress })).rejects.toThrow('outcome unavailable');
    Object.assign(chain, { signerAddress: by });
    await createOnChain({ ...submitted!, participantAgents });
    Object.assign(chain, { signerAddress: ownerAddress });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }).catch((cause: unknown) => cause);
      expect(error).toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(reason) });
      expect((error as Error).message).toMatch(/may still be mined.*sends no second one/);
      expect(await registrationStatus(agent, id)).toBe('pending');
      expect(await hasOnChainBinding(agent, id)).toBe(false);
      expect(agent.subscribedContextGraphs.get(id)?.onChainId).toBeUndefined();
    }
    expect(agent.registerContextGraphOnChain).toHaveBeenCalledOnce();

    // Theirs is retired and ours is mined after all: the name leads to ours.
    (chain as any).contextGraphs.get(1n).active = false;
    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress })).rejects.toThrow('pending registration outcome');
    await createOnChain(submitted!);
    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress })).resolves.toMatchObject({ onChainId: '2' });
    expect(agent.registerContextGraphOnChain).toHaveBeenCalledOnce();
    expect(await registrationStatus(agent, id)).toBe('registered');
  });

  it('keeps pending while the registration that was found cannot be read', async () => {
    const id = 'registration-ambiguous-unread';
    const { agent, chain, ownerAddress } = await fixture(id);
    const createOnChain = chain.createOnChainContextGraph.bind(chain);
    agent.registerContextGraphOnChain = vi.fn(async (params) => {
      await createOnChain(params);
      throw new Error('receipt lookup failed after broadcast');
    });
    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress })).rejects.toThrow('receipt lookup failed');
    vi.spyOn(chain, 'getContextGraphLiveAuthority').mockRejectedValueOnce(new Error('endpoint is down'));

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress })).rejects.toThrow('pending registration outcome');
    expect(await registrationStatus(agent, id)).toBe('pending');
    expect(await hasOnChainBinding(agent, id)).toBe(false);

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress })).resolves.toMatchObject({ onChainId: '1' });
    expect(agent.registerContextGraphOnChain).toHaveBeenCalledOnce();
  });

  it('restores unregistered when only a preparatory transaction is ambiguous', async () => {
    const id = 'registration-preparatory-ambiguous';
    const { agent, ownerAddress } = await fixture(id);
    const approvalFailure = Object.assign(new Error('approval receipt unavailable'), {
      code: 'RPC_RECEIPT_LOOKUP_FAILED',
      txHash: `0x${'ab'.repeat(32)}`,
      contextGraphRegistrationSubmitted: false,
    });
    agent.registerContextGraphOnChain = vi.fn(async () => { throw approvalFailure; });

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toBe(approvalFailure);

    expect(await registrationStatus(agent, id)).toBe('unregistered');
  });

  it('retains pending when a definitive-failure recovery write is rejected', async () => {
    const id = 'registration-recovery-failure';
    const { agent, ownerAddress } = await fixture(id);
    const revert = Object.assign(new Error('registration reverted'), {
      code: 'CALL_EXCEPTION',
      receipt: { status: 0 },
    });
    agent.registerContextGraphOnChain = vi.fn(async () => { throw revert; });
    const originalUpdate = agent.store.update?.bind(agent.store);
    expect(originalUpdate).toBeTypeOf('function');
    agent.store.update = async (sparql, options) => {
      if (sparql.includes('"unregistered"')) {
        throw new Error('registration status store unavailable');
      }
      await originalUpdate!(sparql, options);
    };

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toBe(revert);

    expect(await registrationStatus(agent, id)).toBe('pending');
  });

  it('retains pending when recovery bindings cannot be stored after success', async () => {
    const id = 'registration-binding-failure';
    const { agent, ownerAddress } = await fixture(id);
    agent.registerContextGraphOnChain = vi.fn(async () => successfulRegistration());
    const originalInsert = agent.store.insert.bind(agent.store);
    agent.store.insert = async (quads: Quad[]) => {
      if (quads.some((quad) => (
        quad.predicate === `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`
      ))) {
        throw new Error('binding store unavailable');
      }
      await originalInsert(quads);
    };

    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toThrow('binding store unavailable');

    expect(await registrationStatus(agent, id)).toBe('pending');
  });

  it('installs and flushes compatibility-store fences before retiring old values', async () => {
    const id = 'registration-compatibility-order';
    const { agent, ownerAddress } = await fixture(id);
    const events: string[] = [];
    Reflect.set(agent.store, 'update', undefined);
    const originalInsert = agent.store.insert.bind(agent.store);
    const originalDelete = agent.store.delete.bind(agent.store);
    const originalFlush = agent.store.flush?.bind(agent.store);
    agent.store.insert = async (quads, options) => {
      if (options?.source?.includes('registrationStatus')) {
        events.push(`insert:${quads[0]?.object}`);
      }
      await originalInsert(quads, options);
    };
    agent.store.delete = async (quads, options) => {
      if (options?.source?.includes('registrationStatus')) {
        events.push(`delete:${quads[0]?.object}`);
      }
      await originalDelete(quads, options);
    };
    agent.store.flush = async () => {
      events.push(`flush:${await agent.readLocalContextGraphRegistrationStatus(id)}`);
      await originalFlush?.();
    };
    agent.registerContextGraphOnChain = vi.fn(async () => successfulRegistration());

    await agent.registerContextGraph(id, { callerAgentAddress: ownerAddress });

    expect(events.slice(0, 4)).toEqual([
      'insert:"pending"',
      'flush:pending',
      'delete:"unregistered"',
      'flush:pending',
    ]);
    expect(events).toContain('insert:"registered"');
    expect(events.indexOf('insert:"registered"'))
      .toBeLessThan(events.indexOf('delete:"pending"'));
    expect(await agent.readLocalContextGraphRegistrationStatus(id)).toBe('registered');
  });

  it('treats an interrupted compatibility transition as pending, not local-first', async () => {
    const id = 'registration-compatibility-interrupted';
    const { agent, ownerAddress } = await fixture(id);
    Reflect.set(agent.store, 'update', undefined);
    const originalDelete = agent.store.delete.bind(agent.store);
    agent.store.delete = async (quads, options) => {
      if (options?.source === 'agent.contextGraph.registrationStatus.retirePrevious') {
        throw new Error('compatibility status retirement interrupted');
      }
      await originalDelete(quads, options);
    };
    await expect(agent.registerContextGraph(id, { callerAgentAddress: ownerAddress }))
      .rejects.toThrow('compatibility status retirement interrupted');

    expect(await agent.readLocalContextGraphRegistrationStatus(id)).toBe('pending');
    await expect(agent.isLocalFirstUnregisteredContextGraph(id)).resolves.toBe(false);
  });
});
