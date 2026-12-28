// Focused route tests for POST /api/context-graph/register effective
// publishPolicy resolution (#1085 / PR #1423). Extracted (R8) from the
// catch-all daemon-http-behavior-extra.test.ts so this policy matrix has its
// own home AND runs WITHOUT the daemon-spawn / hardhat harness — these are pure
// route-handler tests over an in-process `createServer` + a stub agent.
//
// The standalone /api/context-graph/register route computes the effective
// publishPolicy itself: an explicit body value wins; an omitted policy is
// rehydrated by reading the canonical `getStoredContextGraphRegistrationOptions`
// store reader LAZILY (only when the body omitted it). These tests pin the
// route's contract: body-wins without a stored read, rehydrate-on-omit, forward
// an explicit `pcaAccountId` with the EFFECTIVE policy for the agent to check,
// keep `pcaAccountId` explicit-only (never read/forward the stored PCA id), and
// stay best-effort (warn, don't 500) on a stored-read failure. OT-RFC-76 adds
// the `publishers` list and the PCA-sponsor mappings.
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { Command } from 'commander';
import { ApiClient } from '../src/api-client.js';
import { registerContextGraphCommand } from '../src/commands/context-graph.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { requestAuthentication } from './_helpers/request-authentication.js';
import { InvalidContextGraphPublishersError, publisherListUnsupportedError } from '@origintrail-official/dkg-chain';

const AUTHOR = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const OTHER = '0x2546BcD3c84621e976D8185a91A922aE77ECEc30';

describe('POST /api/context-graph/register — effective publishPolicy resolution (#1085)', () => {
  async function runRegisterRouteCaptureOpts(
    body: Record<string, unknown>,
    agentOverrides: Record<string, any>,
    route: 'register' | 'create' | `${string}/${'add-participant' | 'remove-participant' | 'approve-join'}` = 'register',
  ): Promise<{ status: number; json: any; registerOpts: any; storedReads: Array<any[]> }> {
    const contextGraphId = String(body.id ?? body.contextGraphId);
    let registerOpts: any = null;
    const storedReads: Array<any[]> = [];
    // Wrap any per-case override of the canonical stored-options reader so we
    // always capture the (cgId) the route reads — proving it reads the resolved
    // CG id, and (via the body-wins case) that it reads LAZILY only when the
    // body omitted the policy. The wrapper stays AFTER `...restOverrides` so a
    // case override cannot drop the capture.
    const { getStoredContextGraphRegistrationOptions: overrideStored, ...restOverrides } = agentOverrides;
    const agent: any = {
      listContextGraphs: async () => [{
        id: contextGraphId,
        uri: `did:dkg:context-graph:${contextGraphId}`,
        subscribed: true,
        synced: true,
      }],
      resolveAgentByToken: () => undefined,
      registerContextGraph: async (_id: string, opts: any) => {
        registerOpts = opts;
        return { onChainId: '42', txHash: '0x' + 'ab'.repeat(32) };
      },
      ...restOverrides,
      // PR #1423 R7 — the route reads the create-time policy from the canonical
      // `getStoredContextGraphRegistrationOptions` reader (the caller-shaped
      // shared resolver was removed) and applies body-wins itself. These ROUTE
      // tests stub that reader per-case AND record its (cgId) args, so they
      // assert ROUTE behavior — including the LAZY read (no call when the body
      // supplied the policy). The wrapper stays AFTER `...restOverrides` so a
      // case override cannot drop the capture.
      getStoredContextGraphRegistrationOptions: async (...a: any[]) => {
        storedReads.push(a);
        return overrideStored
          ? overrideStored(...a)
          : { publishPolicy: undefined, publishAuthorityAccountId: undefined };
      },
    };
    const routeServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handleContextGraphRoutes({
        req, res, agent,
        publisherControl: {}, publisherRuntime: null, config: {}, startedAt: Date.now(),
        dashDb: {}, opWallets: {}, network: {}, tracker: {}, memoryManager: {},
        bridgeAuthToken: undefined, nodeVersion: 'test', nodeCommit: 'test',
        catchupTracker: { jobs: new Map(), latestByContextGraph: new Map() },
        extractionRegistry: {}, fileStore: {}, extractionStatus: new Map(),
        assertionImportLocks: new Map(), vectorStore: {}, embeddingProvider: null,
        validTokens: new Set(), apiHost: '127.0.0.1', apiPortRef: { value: 0 },
        routePlugins: [], url, path: url.pathname,
        requestAgentAddress: '0x0000000000000000000000000000000000000001',
        authentication: requestAuthentication({ kind: 'nodeOperator' }),
      } as any);
      if (!res.writableEnded) { res.statusCode = 404; res.end(); }
    });
    try {
      await new Promise<void>((resolve) => routeServer.listen(0, '127.0.0.1', resolve));
      const address = routeServer.address();
      if (!address || typeof address === 'string') throw new Error('no port');
      const resp = await fetch(`http://127.0.0.1:${address.port}/api/context-graph/${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: resp.status, json: await resp.json(), registerOpts, storedReads };
    } finally {
      await new Promise<void>((resolve, reject) => routeServer.close((e) => (e ? reject(e) : resolve())));
    }
  }

  it('#1085 /register rehydrates the stored publishPolicy when the body omits it', async () => {
    const { status, registerOpts, storedReads } = await runRegisterRouteCaptureOpts(
      { id: 'effective-policy-cg' }, // body omits publishPolicy → route reads stored
      { getStoredContextGraphRegistrationOptions: async () => ({ publishPolicy: 0, publishAuthorityAccountId: undefined }) },
    );
    expect(status).toBe(200);
    // Body omitted the policy, so the route reads stored for the resolved CG id
    // and rehydrates the create-time policy to the chain layer.
    expect(storedReads).toEqual([['effective-policy-cg']]);
    expect(registerOpts.publishPolicy).toBe(0);
    // pcaAccountId is explicit-only — the stored PCA is never forwarded.
    expect(registerOpts.publishAuthorityAccountId).toBeUndefined();
  });

  it('#1085 /register body publishPolicy wins WITHOUT a stored read (lazy)', async () => {
    const { status, registerOpts, storedReads } = await runRegisterRouteCaptureOpts(
      { id: 'body-policy-cg', publishPolicy: 1 },
      { getStoredContextGraphRegistrationOptions: async () => ({ publishPolicy: 0, publishAuthorityAccountId: undefined }) },
    );
    expect(status).toBe(200);
    // The body decided the policy, so the route must NOT read stored at all (the
    // lazy-read contract) and the body value reaches the chain verbatim. A
    // regression that dropped the body override — reading stored and using 0 —
    // fails both assertions.
    expect(storedReads).toEqual([]);
    expect(registerOpts.publishPolicy).toBe(1);
  });

  it('OT-RFC-76: explicit pcaAccountId + effective OPEN policy (rehydrated) goes to the agent, which decides by network', async () => {
    const storedOpen = async () => ({ publishPolicy: 1, publishAuthorityAccountId: undefined });
    // From ContextGraphs 10.1.0 on a PCA only sponsors, so an open graph may name one.
    const sponsored = await runRegisterRouteCaptureOpts(
      { id: 'open-cg', pcaAccountId: '7' }, // body omits publishPolicy → reads stored
      { getStoredContextGraphRegistrationOptions: storedOpen },
    );
    expect(sponsored.storedReads).toEqual([['open-cg']]);
    expect(sponsored.status).toBe(200);
    expect(sponsored.registerOpts).toMatchObject({ publishPolicy: 1, publishAuthorityAccountId: 7n });
    // Before 10.1.0 the agent refuses the combo, and the route answers 400.
    const older = await runRegisterRouteCaptureOpts(
      { id: 'open-cg', pcaAccountId: '7' },
      {
        getStoredContextGraphRegistrationOptions: storedOpen,
        registerContextGraph: async () => { throw new Error('PCA account id can only be used with curated publish policy.'); },
      },
    );
    expect(older.status).toBe(400);
    expect(older.json.error).toMatch(/only be used with curated publish policy/);
  });

  it('#1085 route never reads/forwards the stored publishAuthorityAccountId — explicit-only', async () => {
    const { status, registerOpts } = await runRegisterRouteCaptureOpts(
      { id: 'pca-explicit-only-cg' }, // body omits pcaAccountId + publishPolicy
      { getStoredContextGraphRegistrationOptions: async () => ({ publishPolicy: 0, publishAuthorityAccountId: 999n }) },
    );
    expect(status).toBe(200);
    expect(registerOpts.publishPolicy).toBe(0); // rehydrated
    // The store surfaced a PCA id, but the route forwards ONLY the request
    // body's pcaAccountId (absent here) — never the stored one.
    expect(registerOpts.publishAuthorityAccountId).toBeUndefined();
  });

  it('#1085 stored-read throw is best-effort AT THE ROUTE — 200, request/default policy, warns', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { status, registerOpts } = await runRegisterRouteCaptureOpts(
        { id: 'read-error-cg' }, // body omits publishPolicy → reads stored (which throws)
        { getStoredContextGraphRegistrationOptions: async () => { throw new Error('store down'); } },
      );
      // The store reader throws; the /register route owns the best-effort fall-
      // back — it must NOT 500. Registration proceeds with the request/default
      // policy, and the fall-back is observable (warned), not silent.
      expect(status).toBe(200);
      expect(registerOpts.publishPolicy).toBeUndefined();
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('maps an exact-PCA agent authorization failure to 403', async () => {
    const { status, json } = await runRegisterRouteCaptureOpts(
      { id: 'wrong-pca-agent-cg', publishPolicy: 0, pcaAccountId: '8' },
      {
        registerContextGraph: async () => {
          throw new Error(
            'Context graph "wrong-pca-agent-cg" cannot be PCA-registered: chain signer ' +
            '0x0000000000000000000000000000000000000002 is not a registered agent of PCA account 8 ' +
            '(registered account: 9).',
          );
        },
      },
    );
    expect(status).toBe(403);
    expect(json.error).toMatch(/not a registered agent of PCA account 8/);
  });

  it('maps missing PCA agent lookup support to 501', async () => {
    const { status, json } = await runRegisterRouteCaptureOpts(
      { id: 'unsupported-pca-agent-cg', publishPolicy: 0, pcaAccountId: '8' },
      {
        registerContextGraph: async () => {
          throw new Error(
            'PCA curated context graph registration by an agent requires chain adapter PCA agent lookup support.',
          );
        },
      },
    );
    expect(status).toBe(501);
    expect(json.error).toMatch(/PCA agent lookup support/);
  });

  it('OT-RFC-76: forwards a checked publisher list, and refuses a bad one before registering', async () => {
    const listed = await runRegisterRouteCaptureOpts(
      { id: 'listed-cg', publishPolicy: 0, publishers: [AUTHOR.toLowerCase(), OTHER] },
      {},
    );
    expect(listed.status).toBe(200);
    expect(listed.registerOpts.publishers).toEqual([AUTHOR, OTHER]);
    expect((await runRegisterRouteCaptureOpts({ id: 'unlisted-cg', publishPolicy: 0 }, {})).registerOpts)
      .not.toHaveProperty('publishers');
    const refused = await runRegisterRouteCaptureOpts(
      { id: 'bad-list-cg', publishPolicy: 0, publishers: [AUTHOR, AUTHOR] },
      {},
    );
    expect(refused.status).toBe(400);
    expect(refused.json).toMatchObject({ code: 'INVALID_CONTEXT_GRAPH_PUBLISHERS', error: expect.stringMatching(/Duplicate/) });
    expect(refused.registerOpts).toBeNull();
  });

  it('OT-RFC-76: /create takes a publisher list only to register in the same call', async () => {
    const created: unknown[] = [];
    const agent = {
      createContextGraph: async (opts: unknown) => { created.push(opts); },
      getSubscribedContextGraphs: () => new Map(),
    };
    const create = (body: Record<string, unknown>, overrides: Record<string, any> = {}) =>
      runRegisterRouteCaptureOpts({ name: 'Listed', ...body }, { ...agent, ...overrides }, 'create');
    const later = await create({ id: 'later-cg', publishers: [AUTHOR] });
    expect(later.status).toBe(400);
    expect(later.json).toMatchObject({ code: 'INVALID_CONTEXT_GRAPH_PUBLISHERS', error: expect.stringMatching(/needs "register": true/) });
    expect(created).toEqual([]);
    const now = await create({ id: 'now-cg', register: true, publishPolicy: 0, publishers: [OTHER.toLowerCase()] });
    expect(now.status).toBe(200);
    expect(now.json).toMatchObject({ registered: true, onChainId: '42' });
    expect(now.registerOpts).toMatchObject({ publishPolicy: 0, publishers: [OTHER] });
    // Before ContextGraphs 10.1.0 the agent refuses a PCA id on an open graph: 400, not 500.
    const olderNetwork = await create({ id: 'open-pca-cg', publishPolicy: 1, pcaAccountId: '7' }, {
      createContextGraph: async () => { throw new Error('`publishAuthorityAccountId` is only valid with curated publishPolicy (0).'); },
    });
    expect(olderNetwork.status).toBe(400);
    expect(olderNetwork.json.error).toMatch(/only valid with curated publishPolicy/);
  });

  it('OT-RFC-76: hands the agent a named list with the stored open policy, and answers its refusal with 400', async () => {
    const seen: any[] = [];
    const refuseOpenList = async (_id: string, opts: any) => {
      seen.push(opts);
      if (opts.publishPolicy !== 0) {
        throw new InvalidContextGraphPublishersError('A publisher list applies only to curated contribution (publishPolicy 0); an open graph admits every author.');
      }
      return { onChainId: '42', txHash: '0x' + 'ab'.repeat(32) };
    };
    const storedOpen = async () => ({ publishPolicy: 1, publishAuthorityAccountId: undefined });
    const refused = await runRegisterRouteCaptureOpts(
      { id: 'public-list-cg', publishers: [AUTHOR] },
      { getStoredContextGraphRegistrationOptions: storedOpen, registerContextGraph: refuseOpenList },
    );
    expect(refused.status).toBe(400);
    expect(refused.json).toMatchObject({ code: 'INVALID_CONTEXT_GRAPH_PUBLISHERS', error: expect.stringMatching(/only to curated contribution/) });
    const curated = await runRegisterRouteCaptureOpts(
      { id: 'public-list-cg', publishPolicy: 0, publishers: [AUTHOR] },
      { getStoredContextGraphRegistrationOptions: storedOpen, registerContextGraph: refuseOpenList },
    );
    expect(curated.status).toBe(200);
    expect(seen).toMatchObject([{ publishPolicy: 1, publishers: [AUTHOR] }, { publishPolicy: 0, publishers: [AUTHOR] }]);
  });

  it("OT-RFC-76: maps the agent's publisher-list and PCA-sponsor refusals", async () => {
    const olderNetwork = await runRegisterRouteCaptureOpts(
      { id: 'older-network-cg', publishPolicy: 0, publishers: [AUTHOR] },
      { registerContextGraph: async () => { throw publisherListUnsupportedError(); } },
    );
    expect(olderNetwork.status).toBe(400);
    expect(olderNetwork.json).toMatchObject({ code: 'INVALID_CONTEXT_GRAPH_PUBLISHERS', error: expect.stringMatching(/older than 10\.1\.0/) });
    const notSponsor = await runRegisterRouteCaptureOpts(
      { id: 'not-sponsor-cg', pcaAccountId: '8' },
      {
        registerContextGraph: async () => {
          throw new Error(
            `Context graph "not-sponsor-cg" cannot be sponsored by PCA account 8: chain signer ${OTHER} neither owns it ` +
            'nor is registered to it (registered account: 0). Only a PCA its sending wallet owns or is registered to waives the registration deposit.',
          );
        },
      },
    );
    expect(notSponsor.status).toBe(403);
    expect(notSponsor.json.error).toMatch(/neither owns it nor is registered to it/);
    // A sponsored graph that another local agent curates, whose registration the node's wallet would send.
    const otherCurator = await runRegisterRouteCaptureOpts(
      { id: 'other-curator-cg', pcaAccountId: '8' },
      {
        registerContextGraph: async () => {
          throw new Error(
            `Context graph "other-curator-cg" cannot be PCA-registered: local curator ${AUTHOR} differs from registration chain signer ${OTHER}. ` +
            'The local curator must control the wallet that will own the on-chain Context Graph NFT.',
          );
        },
      },
    );
    expect(otherCurator.status).toBe(403);
    expect(otherCurator.json.error).toMatch(/differs from registration chain signer/);
  });

  it('maps unavailable PCA contract support to 503', async () => {
    const { status, json } = await runRegisterRouteCaptureOpts(
      { id: 'unavailable-pca-cg', publishPolicy: 0, pcaAccountId: '8' },
      {
        registerContextGraph: async () => {
          const err = new Error('DKGPublishingConvictionNFT not deployed on this Hub.');
          Object.assign(err, { code: 'PCA_UNAVAILABLE' });
          throw err;
        },
      },
    );
    expect(status).toBe(503);
    expect(json.error).toMatch(/not deployed on this Hub/);
  });

  it('answers a retryable 503 while the chain does not say whether the name is registered', async () => {
    const { status, json } = await runRegisterRouteCaptureOpts({ id: 'no-answer-cg' }, {
      registerContextGraph: async () => {
        throw Object.assign(new Error('Could not check on chain, so nothing was sent.'), {
          code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'chain-name-binding-unavailable',
        });
      },
    });
    expect(status).toBe(503);
    expect(json).toEqual({
      error: 'Could not check on chain, so nothing was sent.',
      code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
      retryable: true,
    });
  });

  it('answers 403 for a name that is on chain and not usable, never the 409 that clients read as registered', async () => {
    const { status, json } = await runRegisterRouteCaptureOpts({ id: 'taken-cg' }, {
      registerContextGraph: async () => {
        throw Object.assign(new Error('Its name is on chain as 7.'), { code: 'CONTEXT_GRAPH_NAME_TAKEN' });
      },
    });
    expect(status).toBe(403);
    expect(json).toEqual({ error: 'Its name is on chain as 7.', code: 'CONTEXT_GRAPH_NAME_TAKEN' });
  });

  it.each([
    ['CONTEXT_GRAPH_NAME_TAKEN', 403, /cannot be used from this node: registerError says what to do/],
    ['CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', 503, /Use POST \/api\/context-graph\/register to retry/],
  ])('advises another try after a create only where it can help (%s)', async (code, registerErrorStatus, hint) => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { status, json } = await runRegisterRouteCaptureOpts({ id: 'new-cg', name: 'New', register: true }, {
      createContextGraph: async () => undefined,
      getSubscribedContextGraphs: () => new Map(),
      registerContextGraph: async () => {
        throw Object.assign(new Error('Nothing was sent.'), { code, reason: 'chain-name-binding-unavailable' });
      },
    }, 'create').finally(() => vi.restoreAllMocks());
    expect(status).toBe(200);
    expect(json).toMatchObject({
      created: 'new-cg', registered: false, registerError: 'Nothing was sent.', registerErrorStatus, registerErrorCode: code, hint: expect.stringMatching(hint),
    });
  });

  const PENDING = 'CONTEXT_GRAPH_REGISTRATION_PENDING';
  const pendingError = (retryable: boolean) => Object.assign(new Error('Its registration is open.'), { code: PENDING, retryable });

  it.each([true, false])('answers 503 while an earlier registration is open, never the 409 that clients read as registered (retryable: %s)', async (retryable) => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const registerContextGraph = async () => { throw pendingError(retryable); };
    const registered = await runRegisterRouteCaptureOpts({ id: 'open-cg' }, { registerContextGraph });
    const created = await runRegisterRouteCaptureOpts({ id: 'open-cg', name: 'Open', register: true }, {
      createContextGraph: async () => undefined, getSubscribedContextGraphs: () => new Map(), registerContextGraph,
    }, 'create').finally(() => vi.restoreAllMocks());
    expect(registered.status).toBe(503);
    expect(registered.json).toEqual({ error: 'Its registration is open.', code: PENDING, ...(retryable ? { retryable: true } : {}) });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ created: 'open-cg', registered: false, registerErrorStatus: 503, registerErrorCode: PENDING });
  });

  it.each([
    ['add-participant', 'inviteAgentToContextGraph'],
    ['remove-participant', 'removeAgentFromContextGraph'],
    ['approve-join', 'approveJoinRequest'],
  ] as const)('%s answers 409 while the registration is open, and 400 for another refusal', async (action, method) => {
    const answer = async (error: unknown) => {
      const { status, json } = await runRegisterRouteCaptureOpts(
        { id: 'open-cg', agentAddress: `0x${'1'.repeat(40)}` }, { [method]: async () => { throw error; } }, `open-cg/${action}`,
      );
      return [status, json];
    };
    expect(await answer(pendingError(false))).toEqual([409, { error: 'Its registration is open.', code: PENDING }]);
    expect(await answer(pendingError(true))).toEqual([409, { error: 'Its registration is open.', code: PENDING, retryable: true }]);
    expect(await answer(new Error('Only the owner can do that.'))).toEqual([400, { error: 'Only the owner can do that.' }]);
    expect(await answer('no error object')).toEqual([400, { error: 'no error object' }]);
  });

  it('says that no transaction was sent when the same owner had registered the graph before', async () => {
    const takenOver = await runRegisterRouteCaptureOpts({ id: 'twice-cg' }, {
      registerContextGraph: async () => ({ onChainId: '7', alreadyOnChain: true }),
    });
    expect(takenOver.status).toBe(200);
    expect(takenOver.json).toMatchObject({
      registered: 'twice-cg', onChainId: '7', alreadyOnChain: true, hint: expect.stringMatching(/sent no transaction/),
    });

    const registered = await runRegisterRouteCaptureOpts({ id: 'first-cg' }, {});
    expect(registered.json).not.toHaveProperty('alreadyOnChain');
    expect(registered.json.hint).toMatch(/registered on-chain/);
  });
});

describe('dkg context-graph register', () => {
  afterEach(() => vi.restoreAllMocks());

  async function printed(answer: Record<string, unknown>, args: string[]): Promise<{ lines: string[]; request: unknown[] }> {
    const registerContextGraph = vi.fn(async () => answer);
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({ registerContextGraph } as unknown as ApiClient);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const program = new Command().name('dkg').exitOverride();
    registerContextGraphCommand(program);
    await program.parseAsync(['node', 'dkg', 'context-graph', 'register', ...args]);
    expect(registerContextGraph).toHaveBeenCalledTimes(1);
    return { lines: log.mock.calls.map(([line]) => String(line)), request: registerContextGraph.mock.calls[0] };
  }

  it('prints the number and the PCA account of a graph that was registered now', async () => {
    const { lines, request } = await printed(
      { registered: 'my-cg', onChainId: '7' }, ['my-cg', '--publish-policy', '0', '--pca-account-id', '12'],
    );
    expect(request).toEqual(['my-cg', { accessPolicy: undefined, publishPolicy: 0, pcaAccountId: '12' }]);
    expect(lines).toEqual([
      'Context graph registered on-chain:',
      '  ID:         my-cg',
      '  On-chain:   7',
      '  PCA account id: 12',
      '  You can now publish SWM to Verifiable Memory.',
    ]);
  });

  it('says that the graph was on chain already, without a PCA account that was not used', async () => {
    const { lines } = await printed(
      { registered: 'my-cg', onChainId: '7', alreadyOnChain: true, hint: 'No transaction was sent.' },
      ['my-cg', '--publish-policy', '0', '--pca-account-id', '12'],
    );
    expect(lines).toEqual([
      'Context graph was on chain already:',
      '  ID:         my-cg',
      '  On-chain:   7',
      '  No transaction was sent.',
    ]);
  });
});
