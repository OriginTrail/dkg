// SPDX-License-Identifier: Apache-2.0
/**
 * What the routes answer to a share or a publish that waits for the nodes of
 * members on the graph's list of node ids: 409 with a code of its own, and the
 * text that names the members and the way out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextGraphNodeListIncompleteError } from '@origintrail-official/dkg-agent';
import type { OxigraphStore } from '@origintrail-official/dkg-storage';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { daemonState } from '../src/daemon/state.js';
import { classifyPromoteError, safePromoteErrorIdentity } from '../src/daemon/worker/async-promote-error-classification.js';
import { withDurableShareOwner } from './_helpers/durable-share-owner.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CODE = 'CONTEXT_GRAPH_NODE_LIST_INCOMPLETE';
const MEMBERS = [`0x${'11'.repeat(20)}`, `0x${'22'.repeat(20)}`];
const incomplete = () => new ContextGraphNodeListIncompleteError({
  contextGraphId: 'cg-1', graph: 'Private context graph', member: 'DKG agent', agentAddresses: MEMBERS,
});
const stores: OxigraphStore[] = [];
afterEach(async () => {
  daemonState.promoteWorkerAvailable = false;
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

async function post(rawPath: string, body: object, agentParts: object): Promise<{ status: number; body: any }> {
  const answer = { status: 0, body: '' };
  const res = {
    writeHead(status: number) { answer.status = status; return res; },
    end(text?: string) { answer.body = text ?? ''; },
  };
  const agent = withDurableShareOwner({
    probeContextGraphWritePreflight: async () => ({
      storeAvailable: true, exists: true, hasLocalContent: true, declarationFound: true, accessPolicy: 'public', callerAuthorized: true,
    }),
    ...agentParts,
  }, stores);
  const url = new URL(`http://127.0.0.1${rawPath}`);
  await handleKnowledgeAssetsRoutes({
    url, path: url.pathname, res, agent, authentication: requestAuthentication({ kind: 'anonymous' }),
    req: { method: 'POST', url: rawPath, __dkgPrebufferedBody: Buffer.from(JSON.stringify({ contextGraphId: 'cg-1', ...body })) },
  } as unknown as RequestContext);
  return { status: answer.status, body: JSON.parse(answer.body) };
}

describe('a share or publish while members have no node on the graph\'s list', () => {
  it('is answered with 409, the code, every member and the way out on the share route', async () => {
    const { status, body } = await post('/api/knowledge-assets/report/swm/share', {}, {
      assertion: { promote: async () => { throw incomplete(); } },
    });
    expect(status).toBe(409);
    expect(body).toMatchObject({ code: CODE });
    for (const member of MEMBERS) expect(body.error).toContain(member);
    expect(body.error).toContain('POST /api/context-graph/invite');
  });

  it('is reported with the same code when an asset is created and shared at once', async () => {
    const { status, body } = await post('/api/knowledge-assets', {
      name: 'report', alsoShareSwm: true, quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"value"' }],
    }, {
      assertion: {
        history: async () => null, create: async () => 'urn:assertion', write: async () => {},
        finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: MEMBERS[0] }),
        promote: async () => { throw incomplete(); },
      },
    });
    expect(status).toBe(207);
    expect(body.errors).toMatchObject([{ phase: 'swm-share', code: CODE, error: expect.stringContaining(MEMBERS[1]!) }]);
  });

  it.each([
    ['409 with the code', incomplete, 409, CODE],
    ['500 for any other failure, as before', () => new Error('execution reverted'), 500, undefined],
  ])('is answered with %s on the publish route', async (_what, failure, status, code) => {
    const answer = await post('/api/knowledge-assets/report/vm/publish', {}, {
      publishFromFinalizedAssertion: vi.fn(async () => { throw failure(); }),
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(status);
    expect(answer.body.code).toBe(code);
  });

  it('ends a queued share for good, with its name and code in the log', () => {
    expect(classifyPromoteError(incomplete())).toEqual({ classification: 'fatal', retryable: false });
    expect(safePromoteErrorIdentity(incomplete(), 'name')).toBe('ContextGraphNodeListIncompleteError');
    expect(safePromoteErrorIdentity(incomplete(), 'code')).toBe(CODE);
  });
});
