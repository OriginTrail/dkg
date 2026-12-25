// SPDX-License-Identifier: Apache-2.0
/** Creating and writing under a name whose share has expired, and under one whose share has not. */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'expired-share-cg';
const QUADS = [{ subject: 'urn:report', predicate: 'urn:text', object: '"second"', graph: '' }];

async function post(path: string, body: object, states: { shared: string; afterRelease?: string }) {
  let state = states.shared;
  const steps: string[] = [];
  const agent = {
    listContextGraphs: async () => [{ id: CG, uri: `did:dkg:context-graph:${CG}`, name: CG, subscribed: true, synced: true }],
    contextGraphExists: async (id: string) => id === CG,
    resolveAgentByToken: () => undefined,
    assertion: {
      history: vi.fn(async () => ({ state, status: state === 'promoted' ? 'swm-shared' : 'draft-open' })),
      releaseExpiredShare: vi.fn(async () => {
        steps.push('release');
        if (states.afterRelease === undefined) return false;
        state = states.afterRelease;
        return true;
      }),
      create: vi.fn(async () => { steps.push('create'); }),
      write: vi.fn(async () => { steps.push('write'); }),
    },
  };
  const url = new URL(`http://127.0.0.1/api/knowledge-assets${path}`);
  const response = Object.assign(new EventEmitter(), {
    statusCode: 0, body: '', writableEnded: false, setHeader: () => {},
    writeHead(status: number) { this.statusCode = status; return this; },
    end(text?: string) { this.body = text ?? ''; this.writableEnded = true; },
  });
  await handleKnowledgeAssetsRoutes({
    req: Object.assign(new EventEmitter(), {
      method: 'POST', headers: {}, __dkgPrebufferedBody: Buffer.from(JSON.stringify({ contextGraphId: CG, subGraphName: 'reports', ...body })),
    }),
    res: response, agent, url, path: url.pathname, config: {}, requestAgentAddress: 'did:dkg:agent:test',
    authentication: requestAuthentication({ kind: 'anonymous' }), emitMemoryGraphChanged: () => {}, emitNotification: () => {},
    dashDb: { insertNotification: () => 1 },
  } as never);
  expect(response.statusCode, response.body).toBeLessThan(300);
  return { agent, steps, answer: JSON.parse(response.body) };
}
const write = (states: Parameters<typeof post>[2]) => post('/weekly-report/wm/write', { quads: QUADS }, states);

describe('creating a shared asset', () => {
  it('answers with the new draft when the share has expired, not with the old share', async () => {
    const create = (states: Parameters<typeof post>[2]) => post('', { name: 'weekly-report' }, states);
    const { steps, answer } = await create({ shared: 'promoted', afterRelease: 'discarded' });
    expect(steps).toEqual(['release', 'create']);
    expect(answer).toMatchObject({ name: 'weekly-report', status: 'draft-open' });
    expect((await create({ shared: 'promoted' })).answer).toMatchObject({ status: 'swm-shared', alreadyExists: true });
  });
});

describe('wm/write to a shared asset', () => {
  it('starts a new draft when the share has expired', async () => {
    const { agent, steps } = await write({ shared: 'promoted', afterRelease: 'discarded' });
    expect(steps).toEqual(['release', 'create', 'write']);
    expect(agent.assertion.releaseExpiredShare).toHaveBeenCalledWith(CG, 'weekly-report', { subGraphName: 'reports' });
  });

  it('goes to the asset as it is when the share has not expired, or a published version is left', async () => {
    expect((await write({ shared: 'promoted' })).steps).toEqual(['release', 'write']);
    expect((await write({ shared: 'promoted', afterRelease: 'published' })).steps).toEqual(['release', 'write']);
    expect((await write({ shared: 'created' })).steps).toEqual(['write']);
  });
});
