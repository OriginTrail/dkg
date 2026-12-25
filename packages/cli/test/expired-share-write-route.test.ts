// SPDX-License-Identifier: Apache-2.0
/** `POST /api/knowledge-assets/{name}/wm/write` on a name whose share has expired, and on one whose share has not. */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'expired-share-cg';
const QUADS = [{ subject: 'urn:report', predicate: 'urn:text', object: '"second"', graph: '' }];

async function write(states: { shared: string; afterRelease?: string }) {
  let state = states.shared;
  const steps: string[] = [];
  const agent = {
    listContextGraphs: async () => [{ id: CG, uri: `did:dkg:context-graph:${CG}`, name: CG, subscribed: true, synced: true }],
    contextGraphExists: async (id: string) => id === CG,
    resolveAgentByToken: () => undefined,
    assertion: {
      history: vi.fn(async () => ({ state })),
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
  const url = new URL('http://127.0.0.1/api/knowledge-assets/weekly-report/wm/write');
  const response = Object.assign(new EventEmitter(), {
    statusCode: 0, writableEnded: false, setHeader: () => {},
    writeHead(status: number) { this.statusCode = status; return this; },
    end() { this.writableEnded = true; },
  });
  await handleKnowledgeAssetsRoutes({
    req: Object.assign(new EventEmitter(), {
      method: 'POST', headers: {}, __dkgPrebufferedBody: Buffer.from(JSON.stringify({ contextGraphId: CG, subGraphName: 'reports', quads: QUADS })),
    }),
    res: response, agent, url, path: url.pathname, config: {}, requestAgentAddress: 'did:dkg:agent:test',
    authentication: requestAuthentication({ kind: 'anonymous' }), emitMemoryGraphChanged: () => {}, emitNotification: () => {},
  } as never);
  expect(response.statusCode).toBe(200);
  return { agent, steps };
}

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
