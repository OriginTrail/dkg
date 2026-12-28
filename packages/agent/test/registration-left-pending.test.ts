// SPDX-License-Identifier: Apache-2.0
/**
 * A registration whose transaction is never mined: refused because its nonce was used, or dropped.
 * Registering again sends the same transaction once more, which can't cost twice. A new one goes out
 * only once it is certain that the first can't be mined any more.
 *
 * The chain is scripted: one wallet, what is mined and what is final, and what each endpoint knows
 * of it. The proof that a transaction can't be mined any more is the EVM adapter's own code.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EVMChainAdapter, MockChainAdapter, type BeforeRegistrationBroadcast, type CreateOnChainContextGraphParams, type SentContextGraphRegistration, type SentContextGraphRegistrationCall } from '@origintrail-official/dkg-chain';
import { BlazegraphStore, OxigraphStore, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { DKGAgent } from '../src/index.js';
import { endPendingContextGraphRegistration, LocalContextGraphRegistrationStatusStore, type SentRegistrationRecord } from '../src/local-context-graph-registration-status.js';

type End = 'mined' | 'refused for its nonce' | 'no answer';

/** What an endpoint knows: the wallet's next nonce and how many graphs there are. */
interface View { count: number; graphs: number }

function scriptedChain(endpointCount = 1) {
  const chain = new MockChainAdapter('gnosis:100');
  const wallet = chain.signerAddress;
  const mine = chain.createOnChainContextGraph.bind(chain);
  const state = {
    /** The wallet's next nonce, with mined transactions only. */
    count: 5,
    graphs: 0,
    end: 'no answer' as End,
    /** Each registration that was sent. */
    sent: [] as Array<{ nonce: number; params: CreateOnChainContextGraphParams }>,
    /** Per endpoint: its finalized block, and `undefined` when it is down. */
    finalized: Array.from({ length: endpointCount }, (): View | undefined => ({ count: 5, graphs: 0 })),
    /** What the endpoints behind the name lookup know; undefined: everything. */
    lookupKnows: undefined as number | undefined,
    keepsRecord: true,
    /** What comes of a registration that is sent again while its nonce is free, and each of these. */
    again: 'no answer' as 'mined' | 'no answer' | Error,
    sentAgain: [] as SentContextGraphRegistration[],
    /** Happens while it waits for the receipt, before it is sent with higher fees. */
    beforeRaise: undefined as (() => Promise<void>) | undefined,
    /** Whether the adapter can read what the transaction registers. */
    readable: true,
  };
  const now = (): View => ({ count: state.count, graphs: state.graphs });

  chain.createOnChainContextGraph = async (params) => {
    const nonce = state.count;
    const txHash = `0x${(state.sent.length + 1).toString(16).padStart(64, '0')}`;
    if (state.keepsRecord) await params.beforeBroadcast?.({ txHash, from: wallet, nonce, signedTx: `signed ${txHash}` });
    state.sent.push({ nonce, params });
    if (state.end === 'mined') {
      state.count += 1;
      state.graphs += 1;
      return mine(params);
    }
    if (state.end === 'no answer') throw Object.assign(new Error(`tx ${txHash} timed out waiting for a receipt`), { code: 'RPC_TIMEOUT', txHash });
    state.count += 1;
    throw Object.assign(new Error('nonce too low'), { code: 'NONCE_EXPIRED' });
  };

  const resend = async (
    sent: SentContextGraphRegistration,
    beforeBroadcast?: BeforeRegistrationBroadcast,
    requireCurrent?: (call: SentContextGraphRegistrationCall | undefined) => Promise<void>,
  ) => {
    const { params } = state.sent.find(({ nonce }) => nonce === sent.nonce)!;
    const call = state.readable ? {
      nameHash: params.nameHash!, accessPolicy: params.accessPolicy, publishPolicy: params.publishPolicy,
      publishAuthorityAccountId: params.publishAuthorityAccountId ?? 0n, participantAgents: params.participantAgents ?? [],
      ...(params.publishers === undefined ? {} : { publishers: params.publishers }),
    } : undefined;
    await requireCurrent?.(call);
    if (sent.nonce < state.count) throw new Error('nonce too low');
    state.sentAgain.push(sent);
    if (state.again === 'mined') {
      state.count += 1;
      state.graphs += 1;
      await mine(params);
      return BigInt(state.graphs);
    }
    if (state.again !== 'no answer') throw state.again;
    // The wait for the receipt sends it with higher fees, unless the graph has changed, and that is lost, too.
    await state.beforeRaise?.();
    await requireCurrent?.(call);
    await beforeBroadcast?.({ ...sent, txHash: `${sent.txHash}+`, signedTx: `${sent.signedTx}+` });
    throw new Error('timed out waiting for a receipt');
  };
  Object.assign(chain, { resendContextGraphRegistration: resend });

  const lookUp = chain.resolveContextGraphIdsByNameHashes.bind(chain);
  chain.resolveContextGraphIdsByNameHashes = async (names, options: { newestContextGraphId?: bigint } = {}) => {
    const known = state.lookupKnows ?? state.graphs;
    if (known < Number(options.newestContextGraphId ?? 0n)) throw new Error('the endpoints are behind');
    return known < state.graphs ? new Map(names.map((name) => [name, null])) : lookUp(names);
  };

  const evm: any = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:59998', hubAddress: `0x${'01'.padStart(40, '0')}`, chainId: 'gnosis:100',
    privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  });
  evm.init = async () => {};
  evm.contracts = { contextGraphStorage: {} };
  evm.providers = state.finalized.map((_view, index) => {
    const view = () => {
      const known = state.finalized[index];
      if (known === undefined) throw new Error('connection refused');
      return known;
    };
    return {
      getNetwork: async () => ({ chainId: 100n }),
      getBlock: async (tag: string) => { expect(tag).toBe('finalized'); view(); return { number: 100 }; },
      getTransactionCount: async (address: string) => { expect(address).toBe(wallet); return view().count; },
      graphs: async () => BigInt(view().graphs),
    };
  });
  evm.validatedRpcEndpoint = (provider: unknown) => ({ providerForRequest: async () => provider });
  evm.rebindContract = (_storage: unknown, provider: any) => ({ getLatestContextGraphId: () => provider.graphs() });
  const proof = vi.fn(evm.readFinalizedRegistryPastNonce.bind(evm));
  Object.assign(chain, { readFinalizedRegistryPastNonce: proof });

  return {
    chain, state, wallet, proof,
    /** Another transaction of the wallet is mined. */
    otherTransaction: () => { state.count += 1; },
    /** The first registration is mined after all. */
    mineFirst: async () => { state.count += 1; state.graphs += 1; await mine(state.sent[0]!.params); },
    /** Everything up to now is final, at every endpoint or at these. */
    settle: (...endpoints: number[]) => {
      state.finalized = state.finalized.map((view, index) => (endpoints.length === 0 || endpoints.includes(index) ? now() : view));
    },
  };
}

const agents: DKGAgent[] = [];
afterEach(() => { agents.length = 0; vi.restoreAllMocks(); });

async function node(chain: MockChainAdapter, store: TripleStore): Promise<any> {
  const agent = await DKGAgent.create({ name: `left-pending-${agents.length}`, chainAdapter: chain, store }) as any;
  agents.push(agent);
  agent.node = { peerId: '12D3KooWLeftPending', libp2p: { getPeers: () => [] } };
  agent.gossip = { subscribe: vi.fn(), onMessage: vi.fn(), publish: vi.fn(async () => undefined) };
  return agent;
}

const ID = 'left-pending';

/** A graph whose first registration ended like `end`. */
async function leftOpen(end: Exclude<End, 'mined'>, { endpoints = 1, keepsRecord = true, store = new OxigraphStore() as TripleStore, members = [] as string[], isPrivate = true, withAccount = false, ownCurator = false, created = {}, first = {} } = {}) {
  const script = scriptedChain(endpoints);
  const { chain, state, wallet } = script;
  Object.assign(state, { end, keepsRecord });
  let agent = await node(chain, store);
  // The curator is the wallet that sends, or another agent of this node.
  const curator: string = ownCurator ? (await agent.registerAgent('curator', { framework: 'test' })).agentAddress : wallet;
  await agent.createContextGraph({
    id: ID, name: ID, callerAgentAddress: curator, ...(isPrivate ? { private: true } : {}), ...(members.length > 0 ? { allowedAgents: members } : {}), ...created,
  });
  const register = (named: object = {}): Promise<any> => agent.registerContextGraph(ID, { callerAgentAddress: curator, ...named });
  const status = (): Promise<string> => agent.readLocalContextGraphRegistrationStatus(ID);
  // The publishing account that the first registration names.
  const account = withAccount ? (await chain.createPublishingConvictionAccount(ethers.parseEther('100000'))).accountId : undefined;
  await expect(register({ ...first, publishAuthorityAccountId: account })).rejects.toThrow(end === 'no answer' ? 'timed out' : 'nonce too low');
  expect(await status()).toBe('pending');
  Object.assign(state, { end: 'mined', keepsRecord: true });
  /** Registering again leaves the graph pending and sends nothing. */
  const leavesPending = async (retryable: boolean, reason: RegExp, named: object): Promise<string> => {
    const before = state.sent.length;
    const error = await register(named).catch((cause: Error) => cause);
    expect(error).toMatchObject({ code: 'CONTEXT_GRAPH_REGISTRATION_PENDING', retryable });
    expect(error.message).toContain('has a pending registration outcome');
    expect(error.message).toMatch(reason);
    expect(state.sent).toHaveLength(before);
    expect(await status()).toBe('pending');
    return error.message;
  };
  return {
    ...script, register, status, account, curator, agent: () => agent,
    restart: async (reopened: TripleStore = store) => { agent = await node(chain, reopened); },
    /** The same call can succeed later. */
    staysPending: (reason = /may still be|check of it/, named: object = {}) => leavesPending(true, reason, named),
    /** The same call needs a step before. */
    needsAStep: (reason = /is not sent again/, named: object = {}) => leavesPending(false, reason, named),
  };
}

/** Registering again is held after its lookup, until `letGo`. */
async function heldAfterLookup(chain: any, register: () => Promise<any>) {
  const known = Promise.withResolvers<void>();
  const letGo = Promise.withResolvers<void>();
  const lookUp = chain.resolveContextGraphIdsByNameHashes;
  chain.resolveContextGraphIdsByNameHashes = async (...args: unknown[]) => {
    chain.resolveContextGraphIdsByNameHashes = lookUp;
    const answer = await lookUp(...args);
    known.resolve();
    await letGo.promise;
    return answer;
  };
  const held = register();
  await known.promise;
  return { held, letGo: letGo.resolve };
}

describe('a registration that is left pending', () => {
  it.each([
    ['was refused because its nonce was used', 'refused for its nonce', false],
    ['was dropped, and another transaction used its nonce', 'no answer', true],
  ] as const)('is sent again once it %s in a final block', async (_case, end, needsOther) => {
    const { otherTransaction, settle, staysPending, register, restart, status, state } = await leftOpen(end);
    if (needsOther) {
      // Nobody has used the nonce, so the transaction may still be in the pool of some endpoint.
      expect(await staysPending()).toMatch(/with nonce 5 on gnosis:100 is not known to be mined.*sends the same transaction again, which can't cost twice/);
      settle();
      await staysPending();
      otherTransaction();
    }
    // Used, but not final yet.
    await staysPending();
    settle();
    await restart();

    await expect(register()).resolves.toMatchObject({ onChainId: '1' });
    expect(state.sent.map(({ nonce }) => nonce)).toEqual([5, 6]);
    expect(await status()).toBe('registered');
  });

  it('goes through with its own nonce when nobody else uses it', async () => {
    const { restart, register, state, status } = await leftOpen('no answer');
    const again = await register().catch((error: Error) => error);
    expect(again.message).toMatch(/Sending it again did not get it mined now: timed out waiting for a receipt\. Registering again/);
    expect(await status()).toBe('pending');
    await restart();
    state.again = 'mined';
    await expect(register()).resolves.toMatchObject({ onChainId: '1' });

    expect(state.sent).toHaveLength(1);
    expect(state.graphs).toBe(1);
    expect(state.sentAgain.map(({ nonce }) => nonce)).toEqual([5, 5]);
    // The second time it is the version with higher fees that was sent last.
    expect(state.sentAgain[1]!.signedTx).toBe(`${state.sentAgain[0]!.signedTx}+`);
    expect(await status()).toBe('registered');
  });

  it('goes through with the first publish, too', async () => {
    const { agent, wallet, state, status } = await leftOpen('no answer');
    state.again = 'mined';
    const publish = () => agent().ensureRegisteredForPublish(ID, { callerAgentAddress: wallet });
    await Promise.all([publish(), publish()]);
    expect([state.sent.length, state.sentAgain.length, state.graphs]).toEqual([1, 1, 1]);
    expect(await status()).toBe('registered');
  });

  it.each([
    ['for funds', Object.assign(new Error('insufficient funds for gas * price + value'), { code: 'INSUFFICIENT_FUNDS' })],
    ['by the contract', Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION', receipt: { status: 0 } })],
    ['before it was sent', Object.assign(new Error('the store is down'), { transactionSubmitted: false })],
  ])('stays pending when sending it again is refused %s, because the first one may still be mined', async (_case, refusal) => {
    const { staysPending, register, mineFirst, state } = await leftOpen('no answer');
    state.again = refusal;
    expect(await staysPending()).toContain(`did not get it mined now: ${refusal.message}`);
    await mineFirst();
    await expect(register()).resolves.toMatchObject({ onChainId: '1' });
    expect([state.sent.length, state.graphs]).toEqual([1, 1]);
  });

  describe('and the curator is not the wallet that sends it', () => {
    const strict = { strictEoaCuratorMatch: true };

    it.each([
      ['private', true, {}],
      ['public, with a list of publishers,', false, { publishPolicy: 0 }],
    ] as const)('is not sent again for a call that wants both to be the same, and is for one that does not: %s graph', async (_case, isPrivate, named) => {
      const { curator, wallet, register, state, status } = await leftOpen('no answer', { ownCurator: true, isPrivate, first: named });
      state.again = 'mined';
      const refusal = await register({ ...named, ...strict }).catch((error: Error) => error);
      expect([state.sent.length, state.sentAgain.length, state.graphs, await status()]).toEqual([1, 0, 0, 'pending']);

      // The words of a first call.
      const fresh = await node(scriptedChain().chain, new OxigraphStore());
      const other: string = (await fresh.registerAgent('curator', { framework: 'test' })).agentAddress;
      await fresh.createContextGraph({ id: ID, name: ID, callerAgentAddress: other, ...(isPrivate ? { private: true } : {}) });
      const first = await fresh.registerContextGraph(ID, { callerAgentAddress: other, ...named, ...strict }).catch((error: Error) => error);
      expect(first.message).toContain(`the configured chain signer is ${wallet} and strictEoaCuratorMatch was requested`);
      expect(refusal.message).toBe(first.message.replaceAll(other, curator));

      await expect(register(named)).resolves.toMatchObject({ onChainId: '1' });
      expect(state.sentAgain.map(({ nonce }) => nonce)).toEqual([5]);
    });

    it('is used by such a call when it is mined already, because nothing is sent for it', async () => {
      const { mineFirst, register, state, status } = await leftOpen('no answer', { ownCurator: true });
      await mineFirst();
      await expect(register(strict)).resolves.toMatchObject({ onChainId: '1' });
      expect([state.sent.length, state.sentAgain.length, await status()]).toEqual([1, 0, 'registered']);
    });

    it('is not replaced for such a call once it can never be mined', async () => {
      const { register, settle, state } = await leftOpen('refused for its nonce', { ownCurator: true });
      settle();
      await expect(register(strict)).rejects.toThrow('strictEoaCuratorMatch was requested');
      expect([state.sent.length, state.sentAgain.length]).toEqual([1, 0]);
    });

    it('is sent again for such a call when they are the same, or when a publishing account decides', async () => {
      const same = await leftOpen('no answer');
      same.state.again = 'mined';
      await expect(same.register(strict)).resolves.toMatchObject({ onChainId: '1' });
      const { account, register, state } = await leftOpen('no answer', { withAccount: true });
      state.again = 'mined';
      await expect(register({ ...strict, publishPolicy: 0, publishAuthorityAccountId: account })).resolves.toMatchObject({ onChainId: '1' });
      expect([same.state.sentAgain.length, state.sentAgain.length]).toEqual([1, 1]);
    });
  });

  describe('when the graph has changed since', () => {
    const [ANA, BEN, CEM, DEA] = ['a1', 'b2', 'c3', 'd4'].map((byte) => ethers.getAddress(`0x${byte.repeat(20)}`)) as [string, string, string, string];
    /** Members change here only with the metadata of another node of the same owner. */
    const note = async (agent: any, predicate: string, member: string): Promise<void> => {
      await agent.store.insert([{ graph: `did:dkg:context-graph:${ID}/_meta`, subject: `did:dkg:context-graph:${ID}`, predicate, object: `"${member}"` }]);
      agent.contextGraphMetaProjection.markDirty(ID);
    };
    const lower = (agents: readonly string[] = []) => agents.map((agent) => agent.toLowerCase()).sort();

    it.each([
      ['a member was removed', async (agent: any) => note(agent, DKG_ONTOLOGY.DKG_REVOKED_AGENT, BEN),
        `Only in that transaction: ${BEN}. To settle this now`, [ANA]],
      ['a member was added', async (agent: any) => note(agent, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, CEM),
        `Only on this node: ${CEM}. To settle this now`, [ANA, BEN, CEM]],
    ] as const)('is not sent again after %s, and the new one has the present members', async (_case, change, differs, present) => {
      const { agent, wallet, needsAStep, state, otherTransaction, settle, register, status } = await leftOpen('no answer', { members: [ANA, BEN] });
      const first = lower(state.sent[0]!.params.participantAgents);
      expect(first).toEqual(expect.arrayContaining(lower([ANA, BEN])));
      state.again = 'mined';
      await change(agent());

      const answer = await needsAStep(/is not sent again, but it may still be mined/);
      expect(answer).toContain(differs);
      expect(answer).toContain(`make any other transaction with wallet ${wallet}, for example send 0 to itself (with nonce 5, if you can choose it)`);
      expect(answer).toContain('registered with the members and policies it has at that time');
      expect(answer).toMatch(/you can also register again with those of that transaction\.$/);
      expect(answer).not.toContain('sends the same transaction again');
      expect(state.sentAgain).toHaveLength(0);
      expect(state.graphs).toBe(0);

      otherTransaction();
      await needsAStep();
      settle();
      await expect(register()).resolves.toMatchObject({ onChainId: '1' });
      expect(state.sent.map(({ nonce }) => nonce)).toEqual([5, 6]);
      expect(lower(state.sent[1]!.params.participantAgents)).toEqual(lower([...present, ...first.filter((agentAddress) => !lower([ANA, BEN]).includes(agentAddress))]));
      expect(await status()).toBe('registered');
    });

    it('is not sent again by the first publish, either', async () => {
      const { agent, wallet, state, status } = await leftOpen('no answer', { members: [ANA] });
      state.again = 'mined';
      await note(agent(), DKG_ONTOLOGY.DKG_REVOKED_AGENT, ANA);
      await expect(agent().ensureRegisteredForPublish(ID, { callerAgentAddress: wallet })).rejects.toThrow(`Only in that transaction: ${ANA}.`);
      expect([state.sent.length, state.sentAgain.length]).toEqual([1, 0]);
      expect(await status()).toBe('pending');
    });

    it('sees a change that arrives while the wallet is busy, and lets no removal begin until it is done', async () => {
      const { chain, agent, wallet, needsAStep, state } = await leftOpen('no answer', { members: [ANA, BEN] });
      state.again = 'mined';
      const resend = (chain as any).resendContextGraphRegistration;
      Object.assign(chain, {
        resendContextGraphRegistration: async (...args: unknown[]) => {
          await expect(agent().removeAgentFromContextGraph(ID, BEN, wallet)).rejects.toMatchObject({
            code: 'CONTEXT_GRAPH_REGISTRATION_PENDING', retryable: true, message: expect.stringMatching(/is being registered on chain now/),
          });
          await expect(agent().registerContextGraph(ID, { callerAgentAddress: wallet })).rejects.toMatchObject({ code: 'CONTEXT_GRAPH_REGISTRATION_PENDING', retryable: true });
          await note(agent(), DKG_ONTOLOGY.DKG_REVOKED_AGENT, ANA);
          return resend(...args);
        },
      });
      expect(await needsAStep()).toContain(`Only in that transaction: ${ANA}.`);
      expect(state.sentAgain).toHaveLength(0);
    });

    /** Metadata of another node changes who can read the graph. */
    const setAccess = async (agent: any, access: 'public' | 'private'): Promise<void> => {
      const row = { subject: `did:dkg:context-graph:${ID}`, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY };
      await agent.store.deleteByPattern(row);
      await agent.store.insert([{ ...row, graph: `did:dkg:context-graph:${ID}/_meta`, object: `"${access}"` }]);
      agent.contextGraphMetaProjection.markDirty(ID);
    };

    it.each([
      ['private', false, 'It registers a public graph, and the graph on this node is private now.'],
      ['public', true, 'It registers a private graph, and the graph on this node is public now.'],
    ] as const)('is not sent again when the access policy becomes %s after the lookup, while the wallet is busy', async (access, isPrivate, differs) => {
      const { chain, agent, needsAStep, state } = await leftOpen('no answer', { isPrivate });
      state.again = 'mined';
      const resend = (chain as any).resendContextGraphRegistration;
      Object.assign(chain, {
        resendContextGraphRegistration: async (...args: unknown[]) => {
          await setAccess(agent(), access);
          return resend(...args);
        },
      });
      expect(await needsAStep()).toContain(differs);
      expect([state.sentAgain.length, state.graphs]).toEqual([0, 0]);
    });

    it('is not sent with higher fees when the access policy changes during the wait', async () => {
      const { agent, needsAStep, state } = await leftOpen('no answer', { isPrivate: false });
      const record = () => new LocalContextGraphRegistrationStatusStore({ store: agent().store, markProjectionDirty: () => undefined }).readSent(ID);
      const sent = await record();
      state.beforeRaise = () => setAccess(agent(), 'private');
      expect(await needsAStep()).toContain('It registers a public graph, and the graph on this node is private now.');
      expect(state.sentAgain).toHaveLength(1);
      expect(await record()).toEqual(sent);
    });

    it('is found when it is mined although a version with higher fees was not wanted any more', async () => {
      const { agent, chain, register, state, status } = await leftOpen('no answer', { isPrivate: false });
      state.again = 'mined';
      const resend = (chain as any).resendContextGraphRegistration;
      Object.assign(chain, {
        resendContextGraphRegistration: async (sent: unknown, keep: unknown, requireCurrent: (call: unknown) => Promise<void>) => {
          const id = await resend(sent, keep, requireCurrent);
          await expect(requireCurrent(undefined)).rejects.toThrow('has changed since');
          return id;
        },
      });
      await expect(register()).resolves.toMatchObject({ onChainId: '1' });
      expect(await status()).toBe('registered');
      expect((await agent().getCgMeta(ID)).accessPolicy).toBe('public');
    });

    /** The transaction is mined when it is sent again, and the graph here changes in that moment. */
    const minedWhile = (chain: any, state: { again: unknown }, change: () => Promise<void>) => {
      state.again = 'mined';
      const resend = chain.resendContextGraphRegistration;
      Object.assign(chain, {
        resendContextGraphRegistration: async (...args: unknown[]) => {
          const id = await resend(...args);
          await change();
          return id;
        },
      });
    };
    /** What the node does with the event of the registration, which it reads from the chain by itself. */
    const readsEvent = (agent: any, owner: string, accessPolicy: number) => agent.applyOnChainContextGraphObservation(
      { contextGraphId: '1', owner, accessPolicy, publishPolicy: 0, nameHash: agent.contextGraphNameCommitment(ID), observedAtBlock: 1 }, { source: 'event' },
    );

    it.each(['public', 'private'] as const)('says that it is on chain when the access policy changes to %s while it is mined, and how both agree again', async (here) => {
      const there = here === 'public' ? 'private' : 'public';
      const { agent, chain, register, state, status, wallet } = await leftOpen('no answer', { isPrivate: there === 'private' });
      minedWhile(chain, state, () => setAccess(agent(), here));
      const text = `Context graph "${ID}" is on chain as number 1, registered by ${wallet}, so its registration does not have to be paid again. ` +
        `This node does not use it yet, because that registration is ${there} and the graph on this node is ${here}. Both have to be the same. ` +
        'The policy on chain cannot change, and no call changes the one on this node: it comes with the metadata of another node of the owner. ' +
        `Once that node has sent the graph as ${there} again, register again, which uses number 1 and sends nothing. ` +
        `Only if the graph has to be ${here}, create it under another id, which is a new registration and is paid again.`;
      // The second call sends nothing and knows as much.
      for (let call = 0; call < 2; call += 1) await expect(register()).rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: text });
      expect(await status()).toBe('pending');

      await setAccess(agent(), there);
      await expect(register()).resolves.toMatchObject({ onChainId: '1' });
      expect([state.sent.length, state.sentAgain.length, state.graphs, await status()]).toEqual([1, 1, 1, 'registered']);
    });

    it.each(['removed', 'added'] as const)('says that it is on chain when a member was %s while it is mined, and the members can be changed after a moment', async (how) => {
      const { agent, chain, register, state, status, wallet } = await leftOpen('no answer', { members: [ANA] });
      const member: string = how === 'removed' ? ANA : (await agent().registerAgent('joiner', { framework: 'test' })).agentAddress;
      minedWhile(chain, state, () => note(agent(), how === 'removed' ? DKG_ONTOLOGY.DKG_REVOKED_AGENT : DKG_ONTOLOGY.DKG_ALLOWED_AGENT, member));
      const change = () => (how === 'removed'
        ? agent().removeAgentFromContextGraph(ID, member, wallet) : agent().inviteAgentToContextGraph(ID, member, wallet));
      const text = `Context graph "${ID}" is on chain as number 1, registered by ${wallet}, so its registration does not have to be paid again. ` +
        'This node does not use it yet, because its participants, who get the content of a private graph, are not the agents this node allows. ' +
        `${how === 'removed' ? 'On chain only' : 'On this node only'}: ${member}. Add or remove agents, here or on a node that uses the registration, until both ` +
        'lists are the same, and register again, which uses number 1 and sends nothing. Here agents can be changed once this node has learned ' +
        'the number from the chain, which it does by itself, usually within a minute.';
      for (let call = 0; call < 2; call += 1) {
        await expect(register()).rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: text });
        await expect(change()).rejects.toMatchObject({
          code: 'CONTEXT_GRAPH_REGISTRATION_PENDING', retryable: true,
          message: `Context graph "${ID}" is on chain as number 1, so its registration does not have to be paid again. Its members can be changed ` +
            'here once this node has learned that number from the chain, which it does by itself, usually within a minute. Try again then.',
        });
      }
      expect(agent().subscribedContextGraphs.get(ID)?.onChainId).toBeUndefined();

      readsEvent(agent(), wallet, 1);
      await change();
      expect(lower((await chain.getContextGraphParticipantAgents(1n))!).includes(member.toLowerCase())).toBe(how === 'added');
      await expect(register()).resolves.toMatchObject({ onChainId: '1' });
      expect([state.sent.length, state.sentAgain.length, state.graphs, await status()]).toEqual([1, 1, 1, 'registered']);
    });

    it('says that its own transaction may still be mined until its nonce is used for good', async () => {
      const { agent, mineFirst, register, settle } = await leftOpen('no answer', { members: [ANA] });
      await mineFirst();
      await note(agent(), DKG_ONTOLOGY.DKG_REVOKED_AGENT, ANA);
      const open = 'If another node made that registration, the one that this node has sent before may still be mined, so it sends no second one.';
      const answer = async () => (await register().catch((error: Error) => error)).message;
      expect(await answer()).toContain(open);
      settle();
      expect(await answer()).toMatch(/is on chain as number 1.*usually within a minute\.$/);
    });

    it('is sent again when only the order and the case of the members differ', async () => {
      const { state, register } = await leftOpen('no answer', { members: [ANA, BEN] });
      state.again = 'mined';
      const { params } = state.sent[0]!;
      state.sent[0]!.params = { ...params, participantAgents: params.participantAgents!.map((agent) => agent.toLowerCase()).reverse() };
      await expect(register()).resolves.toMatchObject({ onChainId: '1' });
      expect(state.sentAgain).toHaveLength(1);
    });

    it('names at most three agents', async () => {
      const { state, needsAStep } = await leftOpen('no answer', { members: [ANA] });
      const { params } = state.sent[0]!;
      state.sent[0]!.params = { ...params, participantAgents: [...params.participantAgents!, BEN, CEM, DEA, `0x${'e5'.repeat(20)}`] };
      expect(await needsAStep()).toContain(`Only in that transaction: ${BEN}, ${CEM}, ${DEA} and 1 more.`);
    });

    it.each([
      ['private', false, 1, 'It registers a private graph, and the graph on this node is public now.'],
      ['public', true, 0, 'It registers a public graph, and the graph on this node is private now.'],
    ])('is not sent again when it registers a %s graph and the graph is not', async (_case, isPrivate, accessPolicy, differs) => {
      const { state, needsAStep } = await leftOpen('no answer', { isPrivate });
      state.again = 'mined';
      expect(state.sent[0]!.params.accessPolicy).toBe(1 - accessPolicy);
      state.sent[0]!.params = { ...state.sent[0]!.params, accessPolicy };
      expect(await needsAStep()).toContain(differs);
      expect(state.sentAgain).toHaveLength(0);
    });

    it.each([
      [{ accessPolicy: 0 }, 'It has accessPolicy 1, and this call asks for 0.'],
      [{ publishPolicy: 1 }, 'It has publishPolicy 0, and this call asks for 1.'],
      [{ publishAuthorityAccountId: 5n }, 'It has no pcaAccountId (--pca-account-id on the command line), and this call asks for 5.'],
    ])('is not sent again for a call that names %o, and is for one that names the same as before', async (named, differs) => {
      const { state, needsAStep, register } = await leftOpen('no answer');
      state.again = 'mined';
      expect(await needsAStep(undefined, named)).toContain(differs);
      expect(state.sentAgain).toHaveLength(0);
      await expect(register({ accessPolicy: 1, publishPolicy: 0 })).resolves.toMatchObject({ onChainId: '1' });
      expect(state.sentAgain).toHaveLength(1);
    });

    it('is not sent again for a call that names another publisher list, and is for one that names the same or none', async () => {
      const { state, needsAStep, register } = await leftOpen('no answer');
      state.again = 'mined';
      // ContextGraphs 10.1.0: the transaction is a createContextGraphWithPublishers with this list.
      state.sent[0]!.params = { ...state.sent[0]!.params, publishers: [ANA] };
      expect(await needsAStep(undefined, { publishers: [BEN] })).toContain(`Publishers only in that transaction: ${ANA}. Publishers only in this call: ${BEN}.`);
      expect(state.sentAgain).toHaveLength(0);
      await expect(register({ publishers: [ANA.toLowerCase()] })).resolves.toMatchObject({ onChainId: '1' });
      expect(state.sentAgain).toHaveLength(1);
    });

    it('is not sent again for a call that names a publisher list the transaction does not register', async () => {
      const { state, needsAStep, register } = await leftOpen('no answer');
      state.again = 'mined';
      expect(await needsAStep(undefined, { publishers: [ANA] })).toContain('It registers no publisher list, and this call names one.');
      expect(state.sentAgain).toHaveLength(0);
      await expect(register()).resolves.toMatchObject({ onChainId: '1' });
      expect(state.sentAgain).toHaveLength(1);
    });

    it('is not sent again for a strict call that names no list when the transaction lists more than the registering agent', async () => {
      const { state, needsAStep, register, curator } = await leftOpen('no answer');
      state.again = 'mined';
      state.sent[0]!.params = { ...state.sent[0]!.params, publishers: [curator, BEN] };
      expect(await needsAStep(undefined, { strictEoaCuratorMatch: true })).toContain(`Publishers only in that transaction: ${BEN}.`);
      expect(state.sentAgain).toHaveLength(0);
      // The same transaction listing only the registering agent is what a strict registration sends.
      state.sent[0]!.params = { ...state.sent[0]!.params, publishers: [curator.toLowerCase()] };
      await expect(register({ strictEoaCuratorMatch: true })).resolves.toMatchObject({ onChainId: '1' });
      expect(state.sentAgain).toHaveLength(1);
    });

    it('is not sent again for a call that leaves out the publishing account it names, and is for one that names it, too', async () => {
      const { account, state, needsAStep, register } = await leftOpen('no answer', { withAccount: true });
      state.again = 'mined';
      expect(state.sent[0]!.params.publishAuthorityAccountId).toBe(account);
      for (const named of [{}, { publishPolicy: 0 }, { publishPolicy: 0, publishAuthorityAccountId: undefined }]) {
        const answer = await needsAStep(undefined, named);
        expect(answer).toContain(`It has pcaAccountId ${account} (--pca-account-id on the command line), and this call names none.`);
        expect(answer).toMatch(/you can also register again with those of that transaction\.$/);
      }
      expect([state.sentAgain.length, state.graphs]).toEqual([0, 0]);
      await expect(register({ publishPolicy: 0, publishAuthorityAccountId: account })).resolves.toMatchObject({ onChainId: '1' });
      expect(state.sentAgain).toHaveLength(1);
    });

    describe.each([
      ['private', true, 1, 0],
      ['public', false, 0, 1],
    ] as const)('and a %s graph was registered with the other publish policy', (_access, isPrivate, publishPolicy, usual) => {
      const differs = `It has publishPolicy ${publishPolicy}, and this call names none, which means ${usual}.`;

      it('is not sent again for a call that names no policy, and is for one that names it, too', async () => {
        const { state, needsAStep, register } = await leftOpen('no answer', { isPrivate, first: { publishPolicy } });
        state.again = 'mined';
        expect(state.sent[0]!.params.publishPolicy).toBe(publishPolicy);
        const answer = await needsAStep();
        expect(answer).toContain(differs);
        expect(answer).toMatch(/you can also register again with those of that transaction\.$/);
        expect([state.sentAgain.length, state.graphs]).toEqual([0, 0]);
        await expect(register({ publishPolicy })).resolves.toMatchObject({ onChainId: '1' });
        expect(state.sentAgain).toHaveLength(1);
      });

      it('is not sent again by a publish, which says how to go on', async () => {
        const { agent, wallet, state, status } = await leftOpen('no answer', { isPrivate, first: { publishPolicy } });
        state.again = 'mined';
        const error = await agent().ensureRegisteredForPublish(ID, { callerAgentAddress: wallet }).catch((cause: Error) => cause);
        expect(error).toMatchObject({ code: 'CONTEXT_GRAPH_REGISTRATION_PENDING', retryable: false });
        expect(error.message).toContain(differs);
        expect(error.message).toMatch(/you can also register again with those of that transaction\.$/);
        expect([state.sent.length, state.sentAgain.length, state.graphs, await status()]).toEqual([1, 0, 0, 'pending']);
      });

      it('is sent again by a publish when the graph was created with that policy', async () => {
        const { agent, wallet, state, status } = await leftOpen('no answer', { isPrivate, created: { publishPolicy }, first: { publishPolicy } });
        state.again = 'mined';
        await agent().ensureRegisteredForPublish(ID, { callerAgentAddress: wallet });
        expect([state.sent.length, state.sentAgain.length, state.graphs, await status()]).toEqual([1, 1, 1, 'registered']);
      });
    });

    it('is not sent again when it has another name or cannot be read', async () => {
      const { state, needsAStep } = await leftOpen('no answer');
      state.again = 'mined';
      state.readable = false;
      expect(await needsAStep()).toContain("What it registers can't be read.");
      state.readable = true;
      state.sent[0]!.params = { ...state.sent[0]!.params, nameHash: `0x${'0'.repeat(64)}` };
      expect(await needsAStep()).toContain('It registers another name.');
      expect(state.sentAgain).toHaveLength(0);
    });
  });

  describe('the members of a graph whose registration is open', () => {
    const LEAVES = ethers.getAddress(`0x${'a1'.repeat(20)}`);
    const open = async () => {
      const script = await leftOpen('no answer', { members: [LEAVES] });
      const { agent, chain, wallet } = script;
      const joiner: string = (await agent().registerAgent('joiner', { framework: 'test' })).agentAddress;
      const authority = vi.spyOn(agent(), 'resolveRegisteredContextGraphAuthority');
      return {
        ...script, joiner, authority,
        onChain: async () => (await chain.getContextGraphParticipantAgents(1n))!.map((member: string) => member.toLowerCase()),
        change: {
          add: () => agent().inviteAgentToContextGraph(ID, joiner, wallet),
          remove: () => agent().removeAgentFromContextGraph(ID, LEAVES, wallet),
          approve: () => agent().approveJoinRequest(ID, joiner, wallet),
        },
        asksToJoin: async () => {
          await agent().storePendingJoinRequest(ID, await agent().signJoinRequest(ID, joiner), 'joiner', { emitNotification: false });
        },
      };
    };

    it.each(['add', 'remove', 'approve'] as const)('change only after it is registered again: %s', async (how) => {
      const { agent, joiner, change, asksToJoin, authority, onChain, state, register, status } = await open();
      if (how === 'approve') await asksToJoin();
      const members = await agent().getContextGraphParticipantAgentAddresses(ID);
      authority.mockClear();

      const refusal = await change[how]().catch((error: Error) => error);
      expect(refusal).toMatchObject({ code: 'CONTEXT_GRAPH_REGISTRATION_PENDING', retryable: false });
      expect(refusal.message).toBe(`The registration of context graph "${ID}" is still open, so its members can't be changed yet. Register the graph again first, then change the members.`);
      expect(authority).not.toHaveBeenCalled();
      expect(await agent().getContextGraphParticipantAgentAddresses(ID)).toEqual(members);
      if (how === 'approve') expect(await agent().getJoinRequestStatus(ID, joiner)).toBe('pending');

      // Nothing has changed, so registering again sends the same transaction with all members.
      state.again = 'mined';
      await expect(register()).resolves.toMatchObject({ onChainId: '1' });
      expect([state.sent.length, state.sentAgain.length, await status()]).toEqual([1, 1, 'registered']);
      expect(await onChain()).toEqual(expect.arrayContaining([LEAVES.toLowerCase()]));
      await change[how]();
      expect((await onChain()).includes(LEAVES.toLowerCase())).toBe(how !== 'remove');
      expect((await onChain()).includes(joiner.toLowerCase())).toBe(how !== 'remove');
    });

    it('change without that when the node has learned its number from the chain', async () => {
      const { agent, chain, change, mineFirst, onChain, status } = await open();
      await mineFirst();
      await expect(change.remove()).rejects.toMatchObject({ code: 'CONTEXT_GRAPH_REGISTRATION_PENDING' });
      const [name] = [agent().contextGraphNameCommitment(ID)];
      expect((await chain.resolveContextGraphIdsByNameHashes([name])).get(name)).toBe(1n);
      agent().stageOnChainContextGraphBindingFromNameHash(name, '1');
      await change.remove();
      expect(await onChain()).not.toContain(LEAVES.toLowerCase());
      expect(await status()).toBe('pending');
    });

    it('are the business of the owner only', async () => {
      const { agent } = await open();
      await expect(agent().removeAgentFromContextGraph(ID, LEAVES, LEAVES)).rejects.toThrow(/manage participants/);
      await expect(agent().inviteAgentToContextGraph(ID, LEAVES, LEAVES)).rejects.toThrow(/manage invitations/);
    });
  });

  describe('when the metadata of another node of the same owner arrives', () => {
    const OTHER = '12D3KooWOtherNodeOfTheOwner';
    /** Refresh the graph from the owner's other node, which holds the metadata of the graph with this status. */
    const refresh = async (agent: any, status: string) => {
      const graph = `did:dkg:context-graph:${ID}/_meta`;
      const held = await agent.store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
      const quads = held.bindings.map(({ s, p, o }: Record<string, string>) => ({
        subject: s, predicate: p, object: p === DKG_ONTOLOGY.DKG_REGISTRATION_STATUS ? `"${status}"` : o, graph,
      }));
      agent.node.libp2p.getConnections = () => [{ remotePeer: { toString: () => OTHER } }];
      agent.fetchSyncPages = async () => ({ quads, completed: true, resumedFromOffset: 0, checkpointKey: 'other' });
      expect(await agent.refreshMetaFromCurator(ID, { trustedCuratorPeerId: OTHER, force: true })).toBe(true);
      const row = await agent.store.query(`SELECT ?o WHERE { GRAPH <${graph}> { <did:dkg:context-graph:${ID}> <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> ?o } }`);
      expect(row.bindings).toEqual([{ o: `"${status}"` }]);
    };

    it.each([['at once', false], ['after a restart', true]])('stays pending and is sent again with its own nonce %s', async (_when, restarts) => {
      const dir = mkdtempSync(join(tmpdir(), 'left-pending-'));
      try {
        const file = join(dir, 'store.nq');
        const { agent, register, restart, state, status } = await leftOpen('no answer', { store: new OxigraphStore(file) });
        const sentRecord = () => new LocalContextGraphRegistrationStatusStore({ store: agent().store, markProjectionDirty: () => undefined }).readSent(ID);
        const signed = (await sentRecord())!;
        await refresh(agent(), 'unregistered');
        if (restarts) {
          await agent().store.close();
          await restart(new OxigraphStore(file));
        }
        const left = await status();

        state.again = 'mined';
        await register();
        // One registration, from one transaction.
        expect([state.sent.length, state.graphs]).toEqual([1, 1]);
        expect(state.sentAgain).toEqual([expect.objectContaining({ nonce: 5, signedTx: signed.signedTx })]);
        expect([left, await status(), await sentRecord()]).toEqual(['pending', 'registered', undefined]);
        await agent().store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([
      ['may still be mined', 'no answer'],
      ['can never be mined', 'refused for its nonce'],
    ] as const)('is registered when that node says so during the lookup, and its transaction %s', async (_case, end) => {
      const { agent, chain, register, settle, state, status } = await leftOpen(end);
      state.again = 'mined';
      if (end === 'refused for its nonce') settle();
      const { held, letGo } = await heldAfterLookup(chain, register);
      await refresh(agent(), 'registered');
      letGo();
      await expect(held).rejects.toThrow('is already registered on-chain');
      expect(await status()).toBe('registered');
      expect([state.sent.length, state.sentAgain.length]).toEqual([1, 0]);
    });

    it('is registered when that node says so, and nothing is sent again', async () => {
      const { agent, register, state, status } = await leftOpen('no answer');
      state.again = 'mined';
      await refresh(agent(), 'registered');
      expect(await status()).toBe('registered');
      await expect(register()).rejects.toThrow('is already registered on-chain');
      expect([state.sent.length, state.sentAgain.length]).toEqual([1, 0]);
    });
  });

  it('gives the reason of the endpoint without the transaction', async () => {
    const { staysPending, state } = await leftOpen('no answer');
    const signedTx = `0x02${'ab'.repeat(400)}`;
    state.again = ethers.makeError('could not coalesce error', 'UNKNOWN_ERROR', {
      error: { code: -32_010, message: 'ReplacementNotAllowed' }, payload: { id: 7, method: 'eth_sendRawTransaction', params: [signedTx] },
    } as never);
    expect(state.again.message).toContain(signedTx);
    const answer = await staysPending(/did not get it mined now: could not coalesce error .*ReplacementNotAllowed/);
    expect(answer).not.toMatch(/payload|0x[0-9a-f]{65}/);
    expect(answer).toContain(`transaction 0x${'1'.padStart(64, '0')} of wallet`);
  });

  it('is sent again by one of several calls', async () => {
    const { register, state, status } = await leftOpen('no answer');
    state.again = 'mined';
    const outcomes = await Promise.allSettled([register(), register(), register()]);
    expect(outcomes.filter(({ status: end }) => end === 'fulfilled').length).toBeGreaterThan(0);
    expect([state.sent.length, state.sentAgain.length, state.graphs]).toEqual([1, 1, 1]);
    expect(await status()).toBe('registered');
  });

  it('stays pending with an adapter that cannot send it again', async () => {
    const { chain, staysPending, state } = await leftOpen('no answer');
    Object.assign(chain, { resendContextGraphRegistration: undefined });
    expect(await staysPending()).not.toContain('Sending it again');
    expect(state.sentAgain).toHaveLength(0);
  });

  it('is sent anew by the first publish, too', async () => {
    const { settle, agent, wallet, state, status } = await leftOpen('refused for its nonce');
    const publish = () => agent().ensureRegisteredForPublish(ID, { callerAgentAddress: wallet });
    await expect(publish()).rejects.toMatchObject({ registrationOutcomeOpen: true });
    expect(state.sent).toHaveLength(1);

    settle();
    await Promise.all([publish(), publish()]);
    expect(state.sent).toHaveLength(2);
    expect(await status()).toBe('registered');
  });

  it('is used when it is mined late', async () => {
    const { mineFirst, settle, register, state } = await leftOpen('no answer');
    await mineFirst();
    settle();
    await expect(register()).resolves.toMatchObject({ onChainId: '1' });
    expect(state.sent).toHaveLength(1);
  });

  it('is not sent again while the name lookup knows less than the block that has it', async () => {
    const { mineFirst, settle, staysPending, register, state } = await leftOpen('no answer');
    await mineFirst();
    settle();
    state.lookupKnows = 0;
    await staysPending(/check of it did not finish.*Try again in a moment/);
    state.lookupKnows = undefined;
    await expect(register()).resolves.toMatchObject({ onChainId: '1' });
    expect(state.sent).toHaveLength(1);
  });

  it('needs more than half of the endpoints', async () => {
    const { settle, staysPending, register, state } = await leftOpen('refused for its nonce', { endpoints: 3 });
    settle(0);
    await staysPending();
    state.finalized[1] = undefined;
    await staysPending();
    settle(0, 2);
    await expect(register()).resolves.toMatchObject({ onChainId: '1' });
    expect(state.sent).toHaveLength(2);
  });

  it('is sent again once when several calls come together', async () => {
    const { settle, register, state, status } = await leftOpen('refused for its nonce');
    settle();
    const outcomes = await Promise.allSettled([register(), register(), register()]);
    expect(outcomes.filter(({ status: end }) => end === 'fulfilled')).toHaveLength(1);
    expect(state.sent).toHaveLength(2);
    expect(await status()).toBe('registered');
  });

  it('is not sent again on what was known before another call sent a new one', async () => {
    const { settle, register, state, status, proof } = await leftOpen('refused for its nonce');
    settle();
    // The first call has its proof and is held there, while the second one sends a new registration.
    const known = Promise.withResolvers<void>();
    const letGo = Promise.withResolvers<void>();
    const readProof = proof.getMockImplementation()!;
    proof.mockImplementationOnce(async (...args: unknown[]) => {
      const answer = await readProof(...args);
      known.resolve();
      await letGo.promise;
      return answer;
    });
    const held = register();
    await known.promise;
    state.end = 'no answer';
    await expect(register()).rejects.toThrow('timed out');
    expect(state.sent).toHaveLength(2);
    letGo.resolve();

    await expect(held).rejects.toThrow('has a pending registration outcome');
    expect(state.sent).toHaveLength(2);
    expect(await status()).toBe('pending');
  });

  it('is not sent again on what was known before the first call was refused for good', async () => {
    const { chain, state, wallet } = scriptedChain();
    const agent = await node(chain, new OxigraphStore());
    await agent.createContextGraph({ id: ID, name: ID, private: true, callerAgentAddress: wallet });
    const register = () => agent.registerContextGraph(ID, { callerAgentAddress: wallet });
    const send = chain.createOnChainContextGraph;
    const kept = Promise.withResolvers<void>();
    const refuse = Promise.withResolvers<void>();
    chain.createOnChainContextGraph = async (params) => {
      chain.createOnChainContextGraph = send;
      await params.beforeBroadcast?.({ txHash: '0x1', from: wallet, nonce: 5, signedTx: 'signed 0x1' });
      state.sent.push({ nonce: 5, params });
      kept.resolve();
      await refuse.promise;
      throw Object.assign(new Error('insufficient funds for gas * price + value'), { code: 'INSUFFICIENT_FUNDS', transactionSubmitted: false });
    };
    const first = register();
    await kept.promise;
    const { held, letGo } = await heldAfterLookup(chain, register);
    refuse.resolve();
    await expect(first).rejects.toThrow('insufficient funds');
    expect(await agent.readLocalContextGraphRegistrationStatus(ID)).toBe('unregistered');
    letGo();

    // It begins again, so it sends a registration of its own, whose record is kept when the answer is lost.
    await expect(held).rejects.toThrow('timed out');
    expect([state.sentAgain.length, state.sent.length]).toEqual([0, 2]);
    expect(await agent.readLocalContextGraphRegistrationStatus(ID)).toBe('pending');
  });

  it.each([
    ['is mined', 'mined', /is already registered on-chain/, [1, 0]],
    ['is refused for good', 'refused for good', undefined, [1, 0]],
    ['gets no answer', 'no answer', undefined, [1, 1]],
  ] as const)('is looked at anew when the second call came before the record of the first one, which then %s', async (_case, end, refusal, sends) => {
    const { chain, state, wallet } = scriptedChain();
    const agent = await node(chain, new OxigraphStore());
    await agent.createContextGraph({ id: ID, name: ID, private: true, callerAgentAddress: wallet });
    const register = () => agent.registerContextGraph(ID, { callerAgentAddress: wallet });
    const send = chain.createOnChainContextGraph;
    const reached = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    chain.createOnChainContextGraph = async (params) => {
      chain.createOnChainContextGraph = send;
      reached.resolve();
      await goOn.promise;
      if (end !== 'refused for good') return send(params);
      await params.beforeBroadcast?.({ txHash: '0x1', from: wallet, nonce: 5, signedTx: 'signed 0x1' });
      throw Object.assign(new Error('insufficient funds for gas * price + value'), { code: 'INSUFFICIENT_FUNDS', transactionSubmitted: false });
    };
    if (end !== 'refused for good') state.end = end;
    const first = register();
    await reached.promise;
    // The graph is pending already, and there is no record yet.
    const { held, letGo } = await heldAfterLookup(chain, register);
    goOn.resolve();
    await first.catch(() => undefined);
    Object.assign(state, { end: 'mined', again: 'mined' });
    letGo();

    if (refusal === undefined) await expect(held).resolves.toMatchObject({ onChainId: '1' });
    else await expect(held).rejects.toThrow(refusal);
    expect(await agent.readLocalContextGraphRegistrationStatus(ID)).toBe('registered');
    expect([state.sent.length, state.sentAgain.length]).toEqual(sends);
    expect(state.graphs).toBe(1);
  });

  it('keeps the nonce of the second one when that is left open as well', async () => {
    const { settle, otherTransaction, register, staysPending, state } = await leftOpen('refused for its nonce');
    settle();
    state.end = 'no answer';
    await expect(register()).rejects.toThrow('timed out');
    expect(await staysPending()).toContain('with nonce 6');
    otherTransaction();
    settle();
    state.end = 'mined';
    await expect(register()).resolves.toMatchObject({ onChainId: '1' });
    expect(state.sent.map(({ nonce }) => nonce)).toEqual([5, 6, 7]);
  });

  it('stays pending without a record of its transaction, as after an earlier version', async () => {
    const { settle, otherTransaction, needsAStep, proof, mineFirst, register, state } = await leftOpen('no answer', { keepsRecord: false });
    otherTransaction();
    settle();
    expect(await needsAStep(/no record of its transaction/)).toContain('create the graph under another id');
    expect(proof).not.toHaveBeenCalled();
    await mineFirst();
    await expect(register()).resolves.toMatchObject({ onChainId: '1' });
    expect(state.sent).toHaveLength(1);
  });

  it('stays pending on another chain, whose nonces say nothing about it', async () => {
    const { settle, staysPending, chain, proof } = await leftOpen('refused for its nonce');
    settle();
    const resend = vi.spyOn(chain as any, 'resendContextGraphRegistration');
    Object.assign(chain, { chainId: 'base:8453' });
    await staysPending();
    expect(proof).not.toHaveBeenCalled();
    expect(resend).not.toHaveBeenCalled();
  });

  it('is sent again from a store without updates, too', async () => {
    const store = new OxigraphStore() as TripleStore;
    Reflect.set(store, 'update', undefined);
    const { settle, register, staysPending, state } = await leftOpen('refused for its nonce', { store });
    await staysPending();
    settle();
    await expect(register()).resolves.toMatchObject({ onChainId: '1' });
    expect(state.sent).toHaveLength(2);
  });

  it('is not sent when its record cannot be stored, and can be sent on the next try', async () => {
    const { chain, state, wallet } = scriptedChain();
    state.end = 'mined';
    const agent = await node(chain, new OxigraphStore());
    await agent.createContextGraph({ id: ID, name: ID, private: true, callerAgentAddress: wallet });
    const insert = agent.store.insert.bind(agent.store);
    agent.store.insert = async (quads: unknown, options: { source?: string } | undefined) => {
      // The adapter marks a failure before the send like this.
      if (options?.source === 'agent.contextGraph.sentRegistration.keep') throw Object.assign(new Error('store is down'), { transactionSubmitted: false });
      return insert(quads, options);
    };
    await expect(agent.registerContextGraph(ID, { callerAgentAddress: wallet })).rejects.toThrow('store is down');
    expect(state.sent).toHaveLength(0);
    expect(await agent.readLocalContextGraphRegistrationStatus(ID)).toBe('unregistered');
    agent.store.insert = insert;
    await expect(agent.registerContextGraph(ID, { callerAgentAddress: wallet })).resolves.toMatchObject({ onChainId: '1' });
  });
});

describe('a first registration while the member list changes', () => {
  const [ANA, BEN] = ['a1', 'b2'].map((byte) => ethers.getAddress(`0x${byte.repeat(20)}`)) as [string, string];
  /** `change` happens once, after the registration has read the member list and before it is marked as running. */
  const registerWhile = async (change: (agent: any, wallet: string) => Promise<void>) => {
    const { chain, state, wallet } = scriptedChain();
    state.end = 'mined';
    const agent = await node(chain, new OxigraphStore());
    await agent.createContextGraph({ id: ID, name: ID, private: true, callerAgentAddress: wallet, allowedAgents: [ANA, BEN] });
    const readList = vi.spyOn(agent, 'getContextGraphParticipantAgentAddresses');
    const authority = agent.getChainPublishAuthorityAddress.bind(agent);
    vi.spyOn(agent, 'getChainPublishAuthorityAddress').mockImplementationOnce(async (...args: unknown[]) => {
      expect(await readList.mock.results.at(-1)!.value).toEqual(expect.arrayContaining([ANA, BEN]));
      expect(agent.contextGraphRegistrationsInFlight.has(ID)).toBe(false);
      await change(agent, wallet);
      return authority(...args);
    });
    await expect(agent.registerContextGraph(ID, { callerAgentAddress: wallet })).resolves.toMatchObject({ onChainId: '1' });
    expect(state.sent).toHaveLength(1);
    const listed = (agents: readonly string[]) => agents.map((address) => address.toLowerCase()).sort();
    const registered = listed(state.sent[0]!.params.participantAgents!);
    expect(registered).toEqual(listed(await agent.getContextGraphParticipantAgentAddresses(ID)));
    expect(agent.contextGraphRegistrationsInFlight.has(ID)).toBe(false);
    return registered;
  };

  it('registers without a member that was removed meanwhile', async () => {
    const registered = await registerWhile((agent, wallet) => agent.removeAgentFromContextGraph(ID, BEN, wallet));
    expect(registered).toContain(ANA.toLowerCase());
    expect(registered).not.toContain(BEN.toLowerCase());
  });

  it('registers with a member that was added meanwhile', async () => {
    let joiner = '';
    const registered = await registerWhile(async (agent, wallet) => {
      joiner = (await agent.registerAgent('joiner', { framework: 'test' })).agentAddress;
      await agent.inviteAgentToContextGraph(ID, joiner, wallet);
    });
    expect(registered).toEqual(expect.arrayContaining([ANA, BEN, joiner].map((address) => address.toLowerCase())));
  });

  it('waits for a removal that had begun before, and registers without that member', async () => {
    let removal: Promise<void> | undefined;
    const registered = await registerWhile(async (agent, wallet) => {
      const insert = agent.store.insert.bind(agent.store);
      const writes = Promise.withResolvers<void>();
      agent.store.insert = async (quads: Array<{ predicate: string }>, options: unknown) => {
        if (quads.some(({ predicate }) => predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT)) {
          writes.resolve();
          // Held until the registration is marked as running, and has had the time to go on.
          await vi.waitFor(() => expect(agent.contextGraphRegistrationsInFlight.has(ID)).toBe(true));
          await new Promise((resolve) => { setTimeout(resolve, 100); });
        }
        return insert(quads, options);
      };
      removal = agent.removeAgentFromContextGraph(ID, BEN, wallet);
      await writes.promise;
    });
    await removal;
    expect(registered).not.toContain(BEN.toLowerCase());
  });
});

describe('the record of a sent registration', () => {
  const record: SentRegistrationRecord = { txHash: '0x1', from: '0xAa', nonce: 5, signedTx: '0x02', chainId: 'gnosis:100' };
  const GRAPH = 'urn:dkg:local:sent-registrations';
  const quad = (object: string) => ({ subject: `did:dkg:context-graph:${ID}`, predicate: `${GRAPH}:transaction`, object, graph: GRAPH });
  const encoded = (value: unknown) => quad(`"${Buffer.from(JSON.stringify(value)).toString('base64url')}"`);
  const open = () => {
    const store = new OxigraphStore();
    return { store, statuses: new LocalContextGraphRegistrationStatusStore({ store, markProjectionDirty: () => undefined }) };
  };

  it('keeps the higher nonce of a wallet, and the newer one of two wallets or chains', async () => {
    const { statuses } = open();
    for (const [next, kept] of [
      [record, record],
      [{ ...record, nonce: 4 }, record],
      [{ ...record, from: '0xaA', txHash: '0x2' }, { ...record, from: '0xaA', txHash: '0x2' }],
      [{ ...record, from: '0xBb', nonce: 1 }, { ...record, from: '0xBb', nonce: 1 }],
      [{ ...record, from: '0xBb', nonce: 0, chainId: 'base:8453' }, { ...record, from: '0xBb', nonce: 0, chainId: 'base:8453' }],
    ] as const) {
      await statuses.keepSent(ID, next);
      expect(await statuses.readSent(ID)).toEqual(kept);
    }
  });

  it.each([
    ['damaged text', [quad('"no record"')]],
    ['a missing field', [encoded({ ...record, signedTx: undefined })]],
    ['a nonce that is no number', [encoded({ ...record, nonce: '5' })]],
    ['a damaged one beside a good one', [encoded(record), quad('"no record"')]],
    ['two wallets', [encoded(record), encoded({ ...record, from: '0xBb' })]],
  ])('counts as none with %s, and can be written anew', async (_case, quads) => {
    const { store, statuses } = open();
    await store.insert(quads);
    expect(await statuses.readSent(ID)).toBeUndefined();
    await statuses.keepSent(ID, record);
    expect(await statuses.readSent(ID)).toEqual(record);
  });

  it.each([
    ['the same transaction', {}, 'unregistered'],
    ['one of another wallet with that nonce', { from: '0xBb' }, 'pending'],
    ['one on another chain with that nonce', { chainId: 'base:8453' }, 'pending'],
  ])('ends the pending mark only for its own transaction: %s', async (_case, other, left) => {
    const { statuses } = open();
    const kept = { ...record, ...other };
    await statuses.set(ID, 'pending');
    await statuses.keepSent(ID, kept);
    await endPendingContextGraphRegistration(ID, record, statuses, (step) => step());
    expect([await statuses.read(ID), await statuses.readSent(ID)]).toEqual([left, left === 'pending' ? kept : undefined]);
  });

  it.each([['with updates', true], ['without updates', false]])('keeps the graph pending until this node changes the status itself, in a store %s', async (_case, updates) => {
    const { store, statuses } = open();
    if (!updates) Reflect.set(store, 'update', undefined);
    const status = (value: string) => ({ subject: `did:dkg:context-graph:${ID}`, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: `"${value}"`, graph: `did:dkg:context-graph:${ID}/_meta` });
    /** The status row is replaced past this class. */
    const replaced = async (...values: string[]) => {
      await store.deleteByPattern({ subject: status('').subject, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS });
      await store.insert(values.map(status));
      return statuses.read(ID);
    };
    expect(await statuses.read(ID)).toBeNull();
    expect(await replaced('something else')).toBeNull();
    await statuses.set(ID, 'pending');
    await statuses.keepSent(ID, record);
    for (const other of [['unregistered'], [], ['something else'], ['unregistered', 'registered']]) expect(await replaced(...other)).toBe('pending');
    expect(await replaced('registered')).toBe('registered');

    await statuses.set(ID, 'unregistered');
    expect([await statuses.read(ID), await statuses.readSent(ID)]).toEqual(['unregistered', undefined]);
    // A damaged record says as much, and names no transaction.
    await store.insert([quad('"no record"')]);
    expect([await statuses.read(ID), await statuses.readSent(ID)]).toEqual(['pending', undefined]);
    // The record of another graph says nothing.
    await statuses.set(ID, 'unregistered');
    await store.insert([{ ...encoded(record), subject: 'did:dkg:context-graph:another' }]);
    expect(await statuses.read(ID)).toBe('unregistered');
  });

  it('is read together with the status in one question, from a Blazegraph store too', async () => {
    // The endpoint answers the question it gets from what it holds.
    const { store: held, statuses: writer } = open();
    const asked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const result = await held.query(String(init!.body));
      const rows = result.type === 'bindings' ? result.bindings : [];
      const bindings = rows.map((row) => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, { type: 'literal', value: value.replace(/^"|"$/gu, '') }])));
      return new Response(JSON.stringify({ head: { vars: ['status', 'sent'] }, results: { bindings } }), { headers: { 'Content-Type': 'application/sparql-results+json' } });
    });
    const statuses = new LocalContextGraphRegistrationStatusStore({ store: new BlazegraphStore('http://store.invalid/sparql'), markProjectionDirty: () => undefined });
    const status = (value: string) => ({ ...quad(`"${value}"`), predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, graph: `did:dkg:context-graph:${ID}/_meta` });
    const read = async () => {
      const before = asked.mock.calls.length;
      const answer = await statuses.read(ID);
      expect(asked).toHaveBeenCalledTimes(before + 1);
      return answer;
    };
    // What another graph has says nothing about this one.
    await held.insert([status('registered'), encoded(record)].map((other) => ({ ...other, subject: 'did:dkg:context-graph:another' })));
    expect(await read()).toBeNull();
    await writer.set(ID, 'unregistered');
    expect(await read()).toBe('unregistered');
    await held.insert([encoded(record)]);
    expect(await read()).toBe('pending');
    await held.delete([status('unregistered')]);
    expect(await read()).toBe('pending');
    await held.insert([status('registered')]);
    expect(await read()).toBe('registered');
  });

  it('is the one with the higher nonce when a stop between two writes left two', async () => {
    const { store, statuses } = open();
    await store.insert([encoded({ ...record, nonce: 7 }), encoded(record)]);
    expect(await statuses.readSent(ID)).toMatchObject({ nonce: 7 });
  });
});
