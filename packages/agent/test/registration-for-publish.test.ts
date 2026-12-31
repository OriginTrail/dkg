import { describe, it, expect, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/dkg-agent.js';

type Stub = Record<string, any>;

function callEnsure(stub: Stub, cgId: string, opts?: { callerAgentAddress?: string }): Promise<void> {
  return (DKGAgent.prototype as any).ensureRegisteredForPublish.call(stub, cgId, opts);
}

/** Publishes into a new graph that arrive together: one registration is sent, and the others wait for it. */
describe('first publishes into one graph that arrive together', () => {
  const OWNER = '0x00000000000000000000000000000000000000c1';
  const OTHER = '0x00000000000000000000000000000000000000c2';

  /** Registers as the agent does: a second call while one runs is refused, and a success gives the graph its id. */
  function registeringStub() {
    const inFlight = new Set<string>();
    let id: string | null = null;
    const sent: Array<{ caller: string | undefined; end: (error?: unknown) => void }> = [];
    const stub: Stub = {
      contextGraphRegistrationsInFlight: inFlight,
      getStoredContextGraphRegistrationOptions: async () => ({}),
      getContextGraphOnChainId: vi.fn(async () => id),
      registerContextGraph: vi.fn(async (cg: string, opts?: { callerAgentAddress?: string }) => {
        if (id) throw new Error(`Context graph "${cg}" is already registered on-chain`);
        if (inFlight.has(cg)) throw new Error(`Context graph "${cg}" registration is already in flight`);
        inFlight.add(cg);
        try {
          await new Promise<void>((resolve, reject) => {
            sent.push({ caller: opts?.callerAgentAddress, end: (error) => (error === undefined ? resolve() : reject(error)) });
          });
          id = '7';
        } finally {
          inFlight.delete(cg);
        }
      }),
    };
    return { stub, sent, sentCount: (n: number) => vi.waitFor(() => expect(sent).toHaveLength(n)) };
  }
  const refusal = () => Object.defineProperty(
    Object.assign(new Error('insufficient funds for gas * price + value'), { code: 'INSUFFICIENT_FUNDS' }),
    'refusedWalletAddress', { value: '0xPrimary', enumerable: false },
  );
  const outcomeOf = (call: Promise<void>) => call.then(() => 'registered', (error: unknown) => error);

  it('sends one registration, and both go on', async () => {
    const { stub, sent, sentCount } = registeringStub();
    const calls = [callEnsure(stub, 'cg', { callerAgentAddress: OWNER }), callEnsure(stub, 'cg', { callerAgentAddress: OWNER.toUpperCase() })];
    await sentCount(1);
    sent[0]!.end();
    await expect(Promise.all(calls)).resolves.toEqual([undefined, undefined]);
    expect(stub.registerContextGraph).toHaveBeenCalledTimes(1);
  });

  it('gives both the same refusal, with the wallet it names, and forgets it for the next call', async () => {
    const { stub, sent, sentCount } = registeringStub();
    const outcomes = [callEnsure(stub, 'cg'), callEnsure(stub, 'cg')].map(outcomeOf);
    await sentCount(1);
    const refused = refusal();
    sent[0]!.end(refused);
    const [first, second] = await Promise.all(outcomes);
    expect(first).toBe(refused);
    expect(second).toBe(refused);
    expect(second).toMatchObject({ refusedWalletAddress: '0xPrimary' });
    expect(stub.registerContextGraph).toHaveBeenCalledTimes(1);

    const next = callEnsure(stub, 'cg');
    await sentCount(2);
    sent[1]!.end();
    await expect(next).resolves.toBeUndefined();
  });

  it.each([['pending', true], ['unregistered', undefined]])('marks a failure for the queue while the registration is %s', async (status, mark) => {
    const { stub, sent, sentCount } = registeringStub();
    stub.readLocalContextGraphRegistrationStatus = async () => status;
    const outcome = outcomeOf(callEnsure(stub, 'cg'));
    await sentCount(1);
    const timeout = Object.assign(new Error('receipt wait timed out'), { code: 'RPC_TIMEOUT', txHash: '0x12' });
    sent[0]!.end(timeout);
    await expect(outcome).resolves.toBe(timeout);
    expect((timeout as { registrationOutcomeOpen?: boolean }).registrationOutcomeOpen).toBe(mark);
    // What a direct publish answers with is as before.
    expect(Object.keys(timeout)).toEqual(['code', 'txHash']);
  });

  it('lets another caller start over by itself after a failure, and share its own registration', async () => {
    const { stub, sent, sentCount } = registeringStub();
    const first = outcomeOf(callEnsure(stub, 'cg', { callerAgentAddress: OWNER }));
    await sentCount(1);
    const others = [1, 2].map(() => callEnsure(stub, 'cg', { callerAgentAddress: OTHER }));
    const unknown = new Error('receipt wait timed out');
    sent[0]!.end(unknown);
    await expect(first).resolves.toBe(unknown);
    await sentCount(2);
    sent[1]!.end();
    await Promise.all(others);
    expect(sent.map(({ caller }) => caller)).toEqual([OWNER, OTHER]);
  });

  it('gives another caller the graph\'s id after a success, without a second registration', async () => {
    const { stub, sent, sentCount } = registeringStub();
    const first = callEnsure(stub, 'cg', { callerAgentAddress: OWNER });
    await sentCount(1);
    const other = callEnsure(stub, 'cg', { callerAgentAddress: OTHER });
    sent[0]!.end();
    await Promise.all([first, other]);
    expect(stub.registerContextGraph).toHaveBeenCalledTimes(1);
  });

  it('does not hold up another graph, nor another node', async () => {
    const a = registeringStub();
    const b = registeringStub();
    const calls = [callEnsure(a.stub, 'cg-1'), callEnsure(b.stub, 'cg-1'), callEnsure(a.stub, 'cg-2')].map(outcomeOf);
    await a.sentCount(2);
    await b.sentCount(1);
    for (const { end } of [...a.sent, ...b.sent]) end();
    await expect(Promise.all(calls)).resolves.toHaveLength(3);
  });

  it.each([['a success', undefined, 1], ['a failure', new Error('execution reverted'), 2]] as const)(
    'waits for a registration the register route started, then looks again: %s',
    async (_name, failure, registrations) => {
      const { stub, sent, sentCount } = registeringStub();
      const route = outcomeOf(stub.registerContextGraph('cg'));
      await sentCount(1);
      const publish = callEnsure(stub, 'cg');
      sent[0]!.end(failure);
      await route;
      if (registrations === 2) {
        await sentCount(2);
        sent[1]!.end();
      }
      await expect(publish).resolves.toBeUndefined();
      expect(sent).toHaveLength(registrations);
    },
  );

  it('starts over when a registration of the route overtakes its own', async () => {
    const { stub, sent, sentCount } = registeringStub();
    let route: Promise<unknown> | undefined;
    // The route's call is sent while this one still reads the stored options.
    stub.getStoredContextGraphRegistrationOptions = async () => {
      route ??= outcomeOf(stub.registerContextGraph('cg'));
      return {};
    };
    const publish = callEnsure(stub, 'cg');
    await sentCount(1);
    await vi.waitFor(() => expect(stub.registerContextGraph).toHaveBeenCalledTimes(2));
    sent[0]!.end();
    await expect(publish).resolves.toBeUndefined();
    await expect(route).resolves.toBe('registered');
    expect(sent).toHaveLength(1);
  });

  it('registers once for two publishes, and for one that comes while the register route runs', async () => {
    const chain = new MockChainAdapter();
    const owner = chain.signerAddress;
    const register = chain.createOnChainContextGraph.bind(chain);
    const registrations = vi.spyOn(chain, 'createOnChainContextGraph');
    for (const byRoute of [false, true]) {
      registrations.mockClear();
      const id = `${owner}/together-${byRoute}`;
      const node = await DKGAgent.create({ name: `first-publishes-${byRoute}`, chainAdapter: chain }) as any;
      node.node = { peerId: `12D3KooWFirstPublishes${byRoute}`, libp2p: { getPeers: () => [] } };
      node.gossip = { subscribe: vi.fn(), onMessage: vi.fn(), publish: vi.fn(async () => undefined) };
      await node.createContextGraph({ id, name: id, callerAgentAddress: owner, accessPolicy: 0 });
      const publish = () => node.ensureRegisteredForPublish(id, { callerAgentAddress: owner });
      if (byRoute) {
        // The route refuses while a publish registers the graph, so the publish comes once the route's registration is on its way.
        let late: Promise<void> | undefined;
        registrations.mockImplementation((...args) => { late ??= publish(); return register(...args); });
        await node.registerContextGraph(id, { callerAgentAddress: owner });
        await late;
      } else await Promise.all([publish(), publish()]);
      expect(registrations).toHaveBeenCalledTimes(1);
      await expect(node.getContextGraphOnChainId(id)).resolves.toBeTruthy();
    }
  });
});
