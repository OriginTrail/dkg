// SPDX-License-Identifier: Apache-2.0
/** What the write routes answer while an earlier version of the asset is still being published. */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { classifyRetryableUnavailable } from '../src/daemon/routes/knowledge-assets-error-mapping.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { daemonState } from '../src/daemon/state.js';
import { classifyPromoteError } from '../src/daemon/worker/async-promote-error-classification.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'open-publish-cg';
const UAL = 'did:dkg:31337/0x1111111111111111111111111111111111111111/7';
const QUADS = [{ subject: 'urn:report', predicate: 'urn:text', object: '"second"', graph: '' }];
const EXPECTED = {
  expectedAuthorAddress: '0x1111111111111111111111111111111111111111', expectedWmAssertionGraph: 'urn:draft',
  expectedPredecessor: { reservedUal: UAL, swmAssertionRoot: `0x${'22'.repeat(32)}` },
  expectedTarget: { merkleRoot: `0x${'11'.repeat(32)}`, publicTripleCount: 1, privateTripleCount: 0 },
};
const open = () => Object.assign(new Error('An earlier version is being published. Nothing was changed.'),
  { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS', retryable: true });

/** `isOpenAt` names the step that meets the open publish. */
async function post(path: string, body: object, isOpenAt: string, prior: object | null = { state: 'created', status: 'draft-open' }) {
  daemonState.promoteWorkerAvailable = true;
  const steps: string[] = [];
  const step = (name: string, result: unknown = undefined) => vi.fn(async () => {
    steps.push(name);
    if (name === isOpenAt) throw open();
    return result;
  });
  const waitForOpenPublish = step('wait');
  const agent = {
    listContextGraphs: async () => [{ id: CG, uri: `did:dkg:context-graph:${CG}`, name: CG, subscribed: true, synced: true }],
    contextGraphExists: async (id: string) => id === CG,
    resolveAgentByToken: () => undefined,
    promoteQueue: { enqueueAndClaim: vi.fn() },
    waitForOpenPublish,
    assertion: {
      history: async () => prior && { reservedUal: UAL, agentAddress: 'peer', ...prior },
      create: step('create'), write: step('write'), finalize: step('finalize', { merkleRoot: `0x${'11'.repeat(32)}` }), prepareDurableShare: step('share'),
    },
  };
  const url = new URL(`http://127.0.0.1/api/knowledge-assets${path}`);
  const headers: Record<string, unknown> = {};
  const response = Object.assign(new EventEmitter(), {
    statusCode: 0, body: '', writableEnded: false, setHeader: (name: string, value: unknown) => { headers[name] = value; },
    writeHead(status: number, more: object = {}) { this.statusCode = status; Object.assign(headers, more); return this; },
    end(text?: string) { this.body = text ?? ''; this.writableEnded = true; },
  });
  await handleKnowledgeAssetsRoutes({
    req: Object.assign(new EventEmitter(), { method: 'POST', headers: {}, __dkgPrebufferedBody: Buffer.from(JSON.stringify({ contextGraphId: CG, ...body })) }),
    res: response, agent, url, path: url.pathname, config: {}, requestAgentAddress: 'did:dkg:agent:test',
    authentication: requestAuthentication({ kind: 'anonymous' }), emitMemoryGraphChanged: () => {}, emitNotification: () => {},
    dashDb: { insertNotification: () => 1 },
  } as never);
  return { status: response.statusCode, headers, answer: JSON.parse(response.body), steps, waitForOpenPublish };
}
const inProgress = { status: 503, headers: { 'Retry-After': '5' },
  answer: { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS', retryable: true, error: expect.stringContaining('Nothing was changed') } };
const create = { name: 'report', quads: QUADS };

describe('while an earlier version of the asset is being published', () => {
  it.each([
    ['wm/finalize', '/report/wm/finalize', {}, 'finalize'],
    ['wm/finalize-guarded', '/report/wm/finalize-guarded', EXPECTED, 'finalize'],
    ['swm/share', '/report/swm/share', {}, 'share'],
    ['a create that meets it only as it finalizes', '', create, 'finalize'],
  ])('%s answers that the same call can be sent again', async (_route, path, body, isOpenAt) => {
    expect(await post(path, body, isOpenAt)).toMatchObject(inProgress);
  });

  it.each([[{ state: 'created', status: 'draft-open' }], [{ state: 'discarded', status: null }]])('a create with content for the draft writes nothing (%o)', async (prior) => {
    const result = await post('', { ...create, alsoShareSwm: true }, 'wait', prior);
    expect(result).toMatchObject({ ...inProgress, steps: ['wait'] });
    expect(result.waitForOpenPublish).toHaveBeenCalledWith(expect.objectContaining({ contextGraphId: CG, name: 'report', kaUal: UAL, agentAddress: 'peer' }));
  });

  it('a create says what it did when only the share meets it', async () => {
    expect(await post('', { ...create, alsoShareSwm: true }, 'share')).toMatchObject({ ...inProgress, answer: { ...inProgress.answer, created: true, sealed: true } });
  });

  it.each([
    ['a new asset', create, null],
    ['a draft that is not finalized', { ...create, finalize: false }, undefined],
    ['a shared asset, which takes no content', create, { state: 'promoted', status: 'swm-shared' }],
  ])('a create does not wait for %s', async (_case, body, prior) => {
    expect((await post('', body, 'wait', prior as never)).steps).not.toContain('wait');
  });

  it('a share job and routes with their own answers try again', () => {
    const transient = { classification: 'transient', retryable: true };
    expect(classifyPromoteError(open())).toEqual(transient);
    expect(classifyPromoteError(open(), { boundRecovery: true })).toEqual(transient);
    expect(classifyRetryableUnavailable(open())).toEqual({ headers: { 'Retry-After': '5' } });
  });
});
