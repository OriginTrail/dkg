// SPDX-License-Identifier: Apache-2.0
//
// The wallet routes give the node operator the addresses and the host of the RPC
// endpoint, and any other caller the amounts alone.

import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { AllowedHttpAuthentication } from '../src/auth.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { handleStatusRoutes } from '../src/daemon/routes/status.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const WALLETS = [`0x${'01'.repeat(20)}`, `0x${'02'.repeat(20)}`];
const TOKEN = `0x${'0c'.repeat(20)}`;
const RPC_HOST = 'https://rpc.example:8443';
const RPC_URL = 'https://name:word@rpc.example:8443/v2/example?key=example';
const BACKUP_URL = 'https://backup.example/v2/other';

const AGENT = requestAuthentication({ kind: 'agent', agentAddress: `0x${'a1'.repeat(20)}` });
const OPERATORS = [
  ['the node operator', requestAuthentication({ kind: 'nodeOperator' })],
  ['a configured operator address', requestAuthentication({ kind: 'operatorAgent', agentAddress: `0x${'a1'.repeat(20)}` })],
  ['a caller while authentication is off', requestAuthentication({ kind: 'anonymous', mode: 'disabled' })],
] as const;

type Read = () => Promise<unknown>;
const balances = WALLETS.map((address) => ({ address, eth: '1.5', trac: '7.0', symbol: 'TRAC' }));

async function get(path: string, authentication: AllowedHttpAuthentication, read: Read = async () => ({ balances, tokenSymbol: 'TRAC' }), configured = true, rpcUrl = RPC_URL) {
  let status = 0;
  let body = '';
  const url = new URL(`http://127.0.0.1${path}`);
  await handleStatusRoutes({
    req: Object.assign(Readable.from([]), { method: 'GET', url: path, headers: {} }),
    res: {
      writeHead(code: number) { status = code; return this; },
      end(text?: string) { body = text ?? ''; return this; },
    },
    url, path: url.pathname, network: null, authentication,
    routeRpcTransport: { withProvider: read },
    opWallets: { wallets: WALLETS.map((address) => ({ address, privateKey: 'not read here' })) },
    config: {
      name: 'wallet-addresses-view', nodeRole: 'edge',
      chain: { type: 'evm', rpcUrl, rpcUrls: [BACKUP_URL], hubAddress: configured ? TOKEN : undefined, chainId: 'evm:31337' },
    },
  } as unknown as RequestContext);
  return { status, text: body, body: JSON.parse(body) as Record<string, unknown> };
}

function expectNoAddressOrEndpoint(text: string) {
  expect(text).not.toMatch(/0x[0-9a-f]{40}/i);
  expect(text).not.toContain('rpc.example');
  expect(text).not.toContain('backup.example');
}

describe('GET /api/wallets/balances', () => {
  it.each(OPERATORS)('gives %s the addresses, and of the endpoint the scheme and host', async (_who, authentication) => {
    expect((await get('/api/wallets/balances', authentication)).body).toEqual({
      wallets: WALLETS, balances, chainId: 'evm:31337', rpcUrl: RPC_HOST, rpcUrls: [], symbol: 'TRAC',
      rpcEndpointsRedacted: true,
    });
  });

  it('gives the operator no more of the endpoint when the amounts could not be read', async () => {
    const [, operator] = OPERATORS[0];
    const failed = await get('/api/wallets/balances', operator, async () => {
      throw new Error(`server error (request to ${RPC_URL} for ${WALLETS[0]})`);
    });
    expect(failed.body).toMatchObject({ wallets: WALLETS, rpcUrl: RPC_HOST, rpcUrls: [], error: `server error (request to [rpc] for ${WALLETS[0]})` });
    const unconfigured = await get('/api/wallets/balances', operator, undefined, false);
    expect(unconfigured.body).toMatchObject({ rpcUrl: RPC_HOST, rpcUrls: [], error: 'Chain not configured' });
    for (const { text } of [failed, unconfigured]) expect(text).not.toMatch(/v2|key=|word|backup/);
  });

  it('gives the operator no endpoint that has no host to show', async () => {
    const [, operator] = OPERATORS[0];
    expect((await get('/api/wallets/balances', operator, undefined, true, 'rpc.example/v2/example')).body.rpcUrl).toBeNull();
    expect((await get('/api/wallets/balances', operator, undefined, true, 'file:///v2/example')).body.rpcUrl).toBeNull();
  });

  it('gives an agent the amounts of every wallet, without an address or an endpoint', async () => {
    const answer = await get('/api/wallets/balances', AGENT);
    expect(answer).toMatchObject({ status: 200, body: {
      wallets: [],
      balances: balances.map((balance) => ({ ...balance, address: null })),
      chainId: 'evm:31337', rpcUrl: null, rpcUrls: [], symbol: 'TRAC',
      addressesRedacted: true, rpcEndpointsRedacted: true,
    } });
    expectNoAddressOrEndpoint(answer.text);
  });

  it('tells an agent why the amounts could not be read, without an address or an endpoint', async () => {
    const answer = await get('/api/wallets/balances', AGENT, async () => {
      throw new Error(`server error (request to ${RPC_URL} for ${WALLETS[0]})`);
    });
    expect(answer.body).toMatchObject({ wallets: [], balances: [], error: 'server error (request to [rpc] for [address])' });
    expectNoAddressOrEndpoint(answer.text);
  });

  it('gives an agent no endpoint either when the chain is not fully configured', async () => {
    const answer = await get('/api/wallets/balances', AGENT, undefined, false);
    expect(answer.body).toMatchObject({ balances: [], rpcUrl: null, rpcUrls: [], error: 'Chain not configured' });
    expectNoAddressOrEndpoint(answer.text);
  });
});

describe.each(['/api/wallet', '/api/wallets'])('GET %s', (path) => {
  it.each(OPERATORS)('gives %s the addresses', async (_who, authentication) => {
    expect((await get(path, authentication)).body).toEqual({ wallets: WALLETS, chainId: 'evm:31337' });
  });

  it('gives an agent an empty list', async () => {
    expect(await get(path, AGENT)).toMatchObject({
      status: 200, body: { wallets: [], chainId: 'evm:31337', addressesRedacted: true },
    });
  });
});
