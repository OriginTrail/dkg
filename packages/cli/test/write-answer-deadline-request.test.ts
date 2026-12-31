/**
 * A write request's two waits share one deadline: the write preflight's wait
 * for the graph (`context-graph-write-readiness.ts`) and the agent's lookup of
 * a sub-graph this node has not registered. Driven through the daemon's own
 * request handling; the agent is a stand-in that notes how much time its
 * lookup was left. The lookup's side is in the agent package
 * (`sub-graph-owner-lookup.test.ts`).
 */
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { writeAnswerTimeLeftMs } from '@origintrail-official/dkg-core';
import { afterEach, describe, expect, it } from 'vitest';
import { DAEMON_DEFAULT_TIMEOUT_MS } from '../../adapter-openclaw/src/dkg-client.js';
import { createAllowedHttpAuthentication } from '../src/auth.js';
import { registerContextGraphCatchupProgress } from '../src/daemon/context-graph-catchup-progress.js';
import { writeReadinessWait } from '../src/daemon/context-graph-write-readiness.js';
import { handleRequest, type HandleRequestInput } from '../src/daemon/handle-request.js';

const CG = '0x1111111111111111111111111111111111111111/reports-graph';
const originalWait = { ...writeReadinessWait };

/** Creates an asset in a sub-graph of a graph that is caught up `catchupMs` after the write first asked for it; what the lookup had left. */
async function timeLeftForTheLookup(catchupMs: number): Promise<number | undefined> {
  const subscription = { subscribed: true, synced: catchupMs === 0 };
  const stopProgress = registerContextGraphCatchupProgress({ catchingUp: (id) => id === CG });
  let asked = false;
  const seen: Array<number | undefined> = [];
  const agent = {
    resolveAgentAddress: () => '0x2222222222222222222222222222222222222222',
    getSubscribedContextGraphs: () => {
      if (!asked && catchupMs > 0) setTimeout(() => { subscription.synced = true; }, catchupMs);
      asked = true;
      return new Map([[CG, subscription]]);
    },
    listContextGraphs: async () => [{ id: CG, uri: `did:dkg:context-graph:${CG}`, name: CG, ...subscription }],
    contextGraphExists: async () => true,
    contextGraphHasLocalContent: async () => false,
    assertion: {
      history: async () => null,
      create: async () => {
        seen.push(writeAnswerTimeLeftMs());
        throw Object.assign(new Error('the lookup would start here'), { code: 'KA_NOT_FOUND' });
      },
    },
  };
  const body = JSON.stringify({ contextGraphId: CG, name: 'report-1', subGraphName: 'reports' });
  const req = Object.assign(Readable.from([]), {
    method: 'POST', url: '/api/knowledge-assets', headers: { host: '127.0.0.1' }, __dkgPrebufferedBody: Buffer.from(body, 'utf8'),
  });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0,
    writableEnded: false,
    writeHead(status: number) { this.statusCode = status; return this; },
    end() { this.writableEnded = true; return this; },
  });
  try {
    await handleRequest({
      req, res, agent, config: {}, authentication: createAllowedHttpAuthentication({ mode: 'disabled' }),
    } as unknown as HandleRequestInput);
  } finally {
    stopProgress();
  }
  expect(res.statusCode).toBe(404);
  expect(seen).toHaveLength(1);
  return seen[0];
}

describe('the deadline a write\'s waits share', () => {
  afterEach(() => { Object.assign(writeReadinessWait, originalWait); });

  it('leaves the lookup of a sub-graph what the wait for the graph did not use', async () => {
    writeReadinessWait.pollMs = 5;
    const WAITED_MS = 300;

    const left = await timeLeftForTheLookup(WAITED_MS);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(originalWait.answerWithinMs - WAITED_MS + 20);
  });

  it('gives a write that did not wait for its graph no more than that either', async () => {
    const left = await timeLeftForTheLookup(0);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(originalWait.answerWithinMs);
  });

  it('ends inside the time clients give a quick write, with the graph\'s wait inside it', () => {
    expect(originalWait.answerWithinMs).toBeLessThanOrEqual(DAEMON_DEFAULT_TIMEOUT_MS - 5_000);
    expect(originalWait.answerWithinMs - originalWait.timeoutMs).toBeGreaterThanOrEqual(5_000);
  });
});
