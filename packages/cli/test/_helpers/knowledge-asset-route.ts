import { afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TripleStoreAsyncPromoteQueue } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { createServer, type Server } from 'node:http';
import { GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import { storeKnowledgeAssetOperationPublicQuads, type KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import { GraphManager, type TripleStore } from '@origintrail-official/dkg-storage';
import { handleKnowledgeAssetsRoutes } from '../../src/daemon/routes/knowledge-assets.js';
import { daemonState } from '../../src/daemon/state.js';
import { type AsyncPublisherAvailability } from '../../src/publisher-runner.js';
import { requestAuthentication } from './request-authentication.js';

export const CG_ID = 'issue-1116-cg';

export const ASSERTION_NAME = 'seal-asset';

export const UINT72_OVERFLOW_DECIMAL = '4722366482869645213696';

export const ROOTLESS_AUTHOR = '0x1111111111111111111111111111111111111111';

export async function seedRootlessPublicSnapshot(
  store: TripleStore,
  input: { shareOperationId: string; subject: string; object: string; kaNumber?: bigint },
): Promise<{ shareOperationId: string; kaUal: string; kaNumber: string; publicTripleCount: number }> {
  const kaNumber = input.kaNumber ?? 7n;
  const kaUal = `did:dkg:31337/${ROOTLESS_AUTHOR}/${kaNumber}`;
  const quads = [{
    subject: input.subject,
    predicate: 'http://schema.org/name',
    object: input.object,
    graph: '',
  }];
  await storeKnowledgeAssetOperationPublicQuads({
    store,
    graphManager: new GraphManager(store),
    contextGraphId: CG_ID,
    shareOperationId: input.shareOperationId,
    kaUal,
    assertionVersion: '1',
    quads,
    publisherPeerId: 'peer-1',
    accessPolicy: 'public',
  });
  return {
    shareOperationId: input.shareOperationId,
    kaUal,
    kaNumber: kaNumber.toString(),
    publicTripleCount: quads.length,
  };
}

export function rootlessIntent(snapshot: {
  shareOperationId: string; kaUal: string; kaNumber: string; publicTripleCount: number;
}): KnowledgeAssetVmPublishRequest {
  return {
    ...snapshot,
    contextGraphId: CG_ID,
    name: ASSERTION_NAME,
    roots: [],
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    assertionVersion: '1',
    privateTripleCount: 0,
    seal: {
      merkleRoot: `0x${'12'.repeat(32)}`,
      authorAddress: ROOTLESS_AUTHOR,
      signature: { r: `0x${'34'.repeat(32)}`, vs: `0x${'56'.repeat(32)}` },
      schemeVersion: 1,
    },
    sealChainId: '31337',
    sealKav10Address: '0x2222222222222222222222222222222222222222',
    sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
    sealMerkleRoot: `0x${'12'.repeat(32)}`,
    intentKey: `sha256:${'ab'.repeat(32)}`,
  };
}

export const AMBIGUOUS_AUTHORS = [
    '0xA32f1cc125401B55911678847426759094055B2d',
    '0x2222222222222222222222222222222222222222',
  ];

export function throwAmbiguousAuthor(): never {
    throw Object.assign(
      new Error('2 authors have a knowledge asset with this name'),
      { code: 'AMBIGUOUS_ASSERTION_AUTHOR', candidates: AMBIGUOUS_AUTHORS },
    );
  }

export function createKnowledgeAssetRouteHarness() {

  let server: Server | undefined;

  let baseUrl: string;

  let shareStore: OxigraphStore | undefined;

  async function close() {
    daemonState.promoteWorkerAvailable = false;
    await shareStore?.close();
    shareStore = undefined;
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()));
      });
      server = undefined;
    }
  }

  afterEach(close);

  async function startWith(
    assertion: Record<string, unknown>,
    agentOverrides: Record<string, unknown> = {},
    routeOverrides: { requestToken?: string; requestAgentAddress?: string } = {},
    publisherControl: Record<string, unknown> = {},
    publisherRuntime: unknown = {
      checkVmUpdateAuthor: async () => {},
      walletIds: ['0x1111111111111111111111111111111111111111'],
      wallets: [{ address: '0x1111111111111111111111111111111111111111' }],
    },
    config: Record<string, unknown> = {},
    publisherAvailability: AsyncPublisherAvailability = { available: true },
  ) {
    const publisherState = publisherAvailability.available
      ? {
          runtime: publisherRuntime,
          availability: publisherAvailability,
        }
      : {
          runtime: null,
          availability: publisherAvailability,
          ...(publisherAvailability.reason === 'publisher_startup_failed'
            ? { error: new Error('test publisher startup failure') }
            : {}),
        };
    // Keep the route fixture's promote callback, with a real durable owner.
    const shareQueue = typeof assertion.promote === 'function'
      ? new TripleStoreAsyncPromoteQueue(shareStore = new OxigraphStore()) : undefined;
    if (shareQueue) {
      daemonState.promoteWorkerAvailable = true;
      assertion.admitDurableShare = (request: any, workerId: string) => shareQueue.enqueueAndClaim(request, workerId);
      assertion.prepareDurableShare ??= async (_cg: string, _name: string, opts: any) => ({
        agentAddress: opts?.agentAddress ?? ROOTLESS_AUTHOR,
        recoveryBinding: { version: 1, sealDigest: `0x${'11'.repeat(32)}`, inventoryRequired: false,
          intent: { version: 1, operationId: randomUUID(), timestampMs: Date.now(),
            confirmationRequired: false, accessPolicy: 'public', allowedPeers: [] } },
      });
    }
    const agent = {
      async listContextGraphs() {
        return [{
          id: CG_ID,
          uri: `did:dkg:context-graph:${CG_ID}`,
          name: CG_ID,
          subscribed: true,
          synced: true,
        }];
      },
      async contextGraphExists(cgId: string) {
        return cgId === CG_ID;
      },
      promoteQueue: shareQueue,
      resolveAgentByToken: () => undefined,
      assertion,
      // Agent-level methods (e.g. publishFromFinalizedAssertion /
      // ensureRegisteredForPublish for the vm/publish path) — opt-in per test.
      ...agentOverrides,
    };
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      try {
        await handleKnowledgeAssetsRoutes({
          req,
          res,
          agent,
          publisherControl,
          publisherState,
          config,
          startedAt: Date.now(),
          dashDb: { insertNotification: () => 1 },
          opWallets: {},
          network: {},
          tracker: {},
          memoryManager: {},
          bridgeAuthToken: undefined,
          nodeVersion: 'test',
          nodeCommit: 'test',
          catchupTracker: { jobs: new Map(), latestByContextGraph: new Map() },
          extractionRegistry: {},
          fileStore: {},
          extractionStatus: new Map(),
          assertionImportLocks: new Map(),
          vectorStore: {},
          embeddingProvider: null,
          validTokens: new Set(),
          apiHost: '127.0.0.1',
          apiPortRef: { value: 0 },
          url,
          path: url.pathname,
          requestAgentAddress: routeOverrides.requestAgentAddress ?? 'did:dkg:agent:test',
          authentication: routeOverrides.requestToken && agent.resolveAgentByToken(routeOverrides.requestToken)
            ? requestAuthentication({
                kind: 'agent',
                agentAddress: agent.resolveAgentByToken(routeOverrides.requestToken),
                token: routeOverrides.requestToken,
              })
            : requestAuthentication({ kind: 'anonymous' }),
          emitMemoryGraphChanged: () => {},
          emitNotification: () => {},
        } as any);
        if (!res.writableEnded) {
          res.statusCode = 404;
          res.end();
        }
      } catch (err: any) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: `Unhandled: ${err?.message ?? err}` }));
      }
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server!.address();
    if (!addr || typeof addr === 'string') throw new Error('server did not bind');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  async function post(pathSuffix: string, body: Record<string, unknown>) {
    const res = await fetch(`${baseUrl}/api/knowledge-assets/${ASSERTION_NAME}/${pathSuffix}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json, headers: res.headers };
  }

  async function postRoot(body: Record<string, unknown>) {
    const res = await fetch(`${baseUrl}/api/knowledge-assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json };
  }
return { close, startWith, post, postRoot, get baseUrl() { return baseUrl; }, get shareStore() { return shareStore; } };
}
