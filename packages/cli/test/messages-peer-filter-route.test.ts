/**
 * `GET /api/messages?peer=`: the messages with one peer, named by its peer id
 * or by its agent's name. A name nobody has matches no message, as an unknown
 * skill type matches no skill in `GET /api/skills`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DashboardDB } from '@origintrail-official/dkg-node-ui';
import { handleAgentChatRoutes } from '../src/daemon/routes/agent-chat.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const ALICE = '12D3KooWAliceMessagesPeer';
const BOB = '12D3KooWBobMessagesPeer';

let dir: string;
let dashDb: DashboardDB;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dkg-messages-filter-'));
  dashDb = new DashboardDB({ dataDir: dir });
  dashDb.insertChatMessage({ ts: 1, direction: 'in', peer: ALICE, peerName: 'alice', text: 'from alice' });
  dashDb.insertChatMessage({ ts: 2, direction: 'in', peer: BOB, peerName: 'bob', text: 'from bob' });
  dashDb.insertChatMessage({ ts: 3, direction: 'out', peer: BOB, peerName: 'bob', text: 'to bob', delivered: true });
});

afterEach(() => {
  dashDb.close();
  rmSync(dir, { recursive: true, force: true });
});

async function messages(query: string): Promise<{ status: number; texts: string[] }> {
  const res: any = { statusCode: 0, body: '' };
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.end = (body: string) => { res.body = body; };
  const url = new URL(`http://127.0.0.1/api/messages${query}`);
  await handleAgentChatRoutes({
    req: { method: 'GET', url: url.pathname + url.search, headers: {} },
    res,
    agent: { findAgents: async () => [{ name: 'alice', peerId: ALICE }, { name: 'bob', peerId: BOB }] },
    dashDb,
    path: url.pathname,
    url,
    validTokens: new Set<string>(),
    requestAgentAddress: '',
    authentication: requestAuthentication({ kind: 'nodeOperator' }),
  } as unknown as RequestContext);
  return { status: res.statusCode, texts: JSON.parse(res.body).messages.map((m: { text: string }) => m.text) };
}

describe('GET /api/messages by peer', () => {
  it('returns every message without a filter', async () => {
    expect(await messages('')).toEqual({ status: 200, texts: ['from alice', 'from bob', 'to bob'] });
  });

  it.each([
    ['the peer id', ALICE, ['from alice']],
    ['the agent name', 'alice', ['from alice']],
    ['the agent name in other letter case', 'BOB', ['from bob', 'to bob']],
    ['a peer id without messages', '12D3KooWSomebodyElse', []],
    ['a name nobody has', 'charlie', []],
  ])('returns only the messages of the peer named by %s', async (_by, peer, texts) => {
    expect(await messages(`?peer=${peer}`)).toEqual({ status: 200, texts });
  });
});
